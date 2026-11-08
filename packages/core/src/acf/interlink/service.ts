export * as AcfInterlink from "./service.js"

import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm"
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  RcMap,
  Schema,
  Scope,
  Stream,
} from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Model } from "../../model.js"
import { AbsolutePath } from "../../schema.js"
import { Session } from "../../session.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin/service.js"
import { Project } from "../../project.js"
import { AttachedReturn } from "../../session/attached-return.js"
import { SessionEvent } from "../../session/event.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionMessage } from "../../session/message.js"
import { SessionNotice } from "../../session/notice.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionHistory } from "../../session/history.js"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "../../session/sql.js"
import { SessionStore } from "../../session/store.js"
import { Tool } from "../../tool.js"
import { ProfileIdentity } from "../profiles/identity.js"
import { InterlinkIdentity } from "./identity.js"
import { InterlinkLimits } from "./limits.js"
import { InterlinkSql } from "./sql.js"
import { InterlinkText } from "./text.js"

// Native multi-caller Interlink, the home-global service (CP-ocp-103 §2.1). It owns the `_acf_interlink` rows, their
// monotone transitions and every admission into a recipient. Location hooks (the tools, the catalog hook and the
// permission defaults) live in plugin.ts and hold no state.
//
// Ordering (§2.1): every decision that races a native boundary is taken inside serialization that boundary already
// has. The recipient's inbox gate (`SessionInbox.serialized`) orders admission against promotion, cancellation and
// the revert. SubagentJob's delivery lock orders it against a Stop; slice A4 installs that through `Ordering`. Inside
// a gate only the unlocked primitives run, and nothing in a gate section waits on another session.

export type ID = SessionMessage.ID
type SessionID = SessionSchema.ID
type Row = InterlinkSql.Row
type DB = Database.Interface["db"]
const Table = InterlinkSql.InterlinkTable

export interface Settings {
  /** The enabling switch. Only the managed service path sets it, from `experimental.interlink.enabled`. */
  readonly enabled: boolean
  readonly pairLimit: number
  readonly perTurn: number
  readonly bootStageMs: number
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

const unordered: Ordering = { withLock: (effect) => effect, stopped: () => Effect.succeed(false) }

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
}

export interface Receipt {
  readonly id: ID
  readonly kind: InterlinkSql.RowKind
  readonly recipient: SessionID
  readonly task?: ID
  /** For a return: whether it closed its task, or was delivered as a message because the task was already closed. */
  readonly closed?: boolean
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
}

/** A new session's target, read in its project's Location after activation (P-3, §2.4 step 3). */
export interface Catalog {
  readonly agent: Agent.Info | undefined
  /**
   * CP-102's P-3 read of that agent: `unavailable` (catalog-unavailable) when the target generation is not verified
   * complete. For a profiled agent whose requested profile exists, the active preflight's model is `selection`;
   * `problem` is the preflight's refusal (unknown or ambiguous profile, no model, model or variant not served).
   */
  readonly read?: ProfileIdentity.Catalog
  readonly selection?: Model.Ref
  readonly problem?: string
  /** D-21: whether the agent would be shown `interlink` in a fresh session there. */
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
   * D-21 in the target's loaded Location, as `identify` loads it: whether its agent would be shown `interlink`, by the
   * exact whole-tool check. False when the agent no longer resolves.
   */
  readonly reachable: (session: SessionSchema.Info) => Effect.Effect<boolean, Refused>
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
   * the agent there. Used only for a new session, after the caller's directory gate.
   */
  readonly catalog: (location: Location.Ref, agent: Agent.ID, profile?: string) => Effect.Effect<Catalog, Refused>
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
   * §2.12 `report` input: every task's measurement fields, never its payload. Open tasks are measured live, with one
   * read per recipient however many of its tasks are open.
   */
  readonly measurements: () => Effect.Effect<readonly Measurement[]>
  /** The exact text of a task's prompt or return, from a named retained source, or undefined when none remains. */
  readonly text: (id: ID) => Effect.Effect<string | undefined>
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
      /** The first line of the send's text, kept in the pair's recent exchanges for the reset ask. */
      readonly first: string
    },
    ask: (info: InterlinkLimits.Ask) => Effect.Effect<void, E, R>,
    send: (asked: boolean) => Effect.Effect<A, E | Refused, R>,
    receiptOf: (value: A) => Receipt,
  ) => Effect.Effect<A, E | Refused, R>
  /** The sender's tool call returned its receipt; boot's receipt check skips the row from now on (§2.14). */
  readonly confirm: (id: ID) => Effect.Effect<void>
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

export class Service extends Context.Service<Service, Interface>()("@opencode/acf/Interlink") {}

const OPEN: InterlinkSql.TaskState = "open"

/** The committed native events the service acts on after they commit (§2.8, §2.10, §2.13). */
const watched = [
  SessionEvent.InboxEnqueued,
  SessionEvent.InboxCancelled,
  SessionEvent.Deleted,
  SessionEvent.RevertEvent.Committed,
  SessionEvent.AgentSelected,
  Agent.Event.Updated,
] as const
const live: readonly InterlinkSql.Admitted[] = ["pending", "admitted"]

const make = (settings: Settings) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const inbox = yield* SessionInbox.Service
    const instances = yield* Instance.Service
    const projectService = yield* Project.Service
    const jobs = yield* Job.Service
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const scope = yield* Scope.Scope
    const state = { ordering: unordered, ready: false }
    // Until the table exists no reader or projector issues SQL against it (§2.3, §2.10).
    if (settings.enabled) state.ready = yield* InterlinkSql.exists(db)
    const ensure = Effect.gen(function* () {
      if (state.ready) return
      yield* InterlinkSql.ensure(db)
      state.ready = true
    })
    const now = Clock.currentTimeMillis
    /**
     * One immediate transaction. It holds the database's only connection permit (`database/sqlite.ts:62-71`), so no
     * other statement in this process interleaves with its reads and writes.
     */
    const atomically = <A>(effect: Effect.Effect<A>) =>
      db.transaction(() => effect, { behavior: "immediate" }).pipe(Effect.orDie)

    if (settings.enabled) yield* project(db, bus, state)

    const row = (id: ID) =>
      state.ready ? db.select().from(Table).where(eq(Table.id, id)).get().pipe(Effect.orDie) : Effect.succeed(undefined)

    const byCall: Interface["byCall"] = (sender) =>
      state.ready
        ? db
            .select()
            .from(Table)
            .where(
              and(
                eq(Table.sender_session, sender.sessionID),
                eq(Table.sender_message, sender.messageID),
                eq(Table.sender_call, sender.callID),
              ),
            )
            .get()
            .pipe(Effect.orDie)
        : Effect.succeed(undefined)

    /** The input's native presence: still waiting in the inbox, or promoted into the recipient's transcript. */
    const presence = Effect.fnUntraced(function* (recipient: SessionID, id: ID) {
      const waiting = yield* db
        .select({ seq: SessionInboxTable.enqueued_seq })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.id, id), eq(SessionInboxTable.session_id, recipient)))
        .get()
        .pipe(Effect.orDie)
      if (waiting) return { type: "inbox" as const, seq: waiting.seq }
      const stored = yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.id, id), eq(SessionMessageTable.session_id, recipient)))
        .get()
        .pipe(Effect.orDie)
      if (stored) return { type: "transcript" as const, seq: stored.seq }
      return { type: "absent" as const }
    })

    /** Settles a live input from its native presence; monotone, so a repeated or late write changes nothing. */
    const settle = Effect.fnUntraced(function* (
      id: ID,
      found: { readonly type: "inbox" | "transcript"; readonly seq: number },
    ) {
      const at = yield* now
      if (found.type === "inbox")
        return yield* db
          .update(Table)
          .set({ admitted: "admitted", enqueued_seq: found.seq, time_admitted: at })
          .where(and(eq(Table.id, id), eq(Table.admitted, "pending")))
          .run()
          .pipe(Effect.orDie, Effect.asVoid)
      yield* db
        .update(Table)
        .set({ admitted: "read", read_seq: found.seq, payload: null, time_read: at })
        .where(and(eq(Table.id, id), inArray(Table.admitted, live)))
        .run()
        .pipe(Effect.orDie)
    })

    /** Permanent non-delivery: the input becomes undeliverable and, for a task, the task closes. */
    const undeliverable = Effect.fnUntraced(function* (id: ID, reason: string) {
      const at = yield* now
      yield* atomically(
        Effect.gen(function* () {
          yield* db
            .update(Table)
            .set({ admitted: "undeliverable", admitted_reason: reason, payload: null })
            .where(and(eq(Table.id, id), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie)
          yield* closeTasks(
            { state: "closed", reason: "undeliverable", time_closed: at },
            and(eq(Table.id, id), eq(Table.kind, "task")),
          )
        }),
      )
    })

    /**
     * Admission inside the recipient's inbox gate (§2.5). Only the gate's unlocked primitives run here; the section is
     * a row read, at most one admission and a presence lookup. The caller holds the Stop ordering lock. An input an
     * earlier attempt already admitted or that was already read needs no check of its own: `inbox.admit` reconciles
     * first-wins against the inbox and the transcript (`inbox.ts:177-190`) and publishes nothing for it.
     */
    const admitInGate = (recipient: SessionID, id: ID, collect?: Set<SessionID>) =>
      SessionInbox.serialized(
        recipient,
        Effect.gen(function* () {
          const current = yield* row(id)
          if (current === undefined || current.admitted !== "pending") return current
          const session = yield* store.get(recipient)
          if (session === undefined) {
            yield* undeliverable(id, "deleted")
            return yield* row(id)
          }
          const payload = current.payload
          if (payload === null) {
            yield* undeliverable(id, "no stored input")
            return yield* row(id)
          }
          const marker = SessionNotice.marker(payload.metadata)
          if (marker !== undefined && (yield* SessionNotice.find(db, recipient, marker)) !== undefined) {
            // The notice's key is the row's own ID; an earlier attempt already stored it.
            const found = yield* presence(recipient, id)
            if (found.type !== "absent") yield* settle(id, found)
            return yield* row(id)
          }
          const admitted = yield* inbox
            .admit({
              id,
              sessionID: recipient,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make({
                  text: payload.text,
                  description: payload.description,
                  metadata: payload.metadata,
                }),
                delivery: marker === undefined ? payload.delivery : "steer",
              },
            })
            .pipe(
              Effect.as(true),
              Effect.catchTag("SessionInbox.LifecycleConflict", () => Effect.succeed(false)),
            )
          if (!admitted) {
            // The ID names other input: the stored payload is permanently refused.
            yield* undeliverable(id, "conflicting input")
            return yield* row(id)
          }
          const after = yield* presence(recipient, id)
          if (after.type !== "absent") yield* settle(id, after)
          // The wake rule (§2.5): taken in the admission's own section, never deferred. A passive notice never wakes.
          // Boot collects instead, and wakes after native recovery (§2.14).
          // wake is the row's own decision: false exactly for a passive stored notice (`notice`).
          if (
            payload.wake &&
            after.type === "inbox" &&
            !session.revert &&
            !(yield* state.ordering.stopped(recipient))
          ) {
            if (collect === undefined) yield* execution.wake(recipient)
            else collect.add(recipient)
          }
          return yield* row(id)
        }),
      )

    const admitUnder = (recipient: SessionID, id: ID, collect?: Set<SessionID>) =>
      state.ordering.withLock(admitInGate(recipient, id, collect))

    const receipt = (current: Row | undefined, repeated: boolean, closed?: boolean) =>
      current === undefined
        ? Effect.die(new Error("Interlink row vanished after its write"))
        : Effect.succeed<Receipt>({
            id: current.id,
            kind: current.kind,
            recipient: current.recipient_session,
            ...(current.task === null ? {} : { task: current.task }),
            ...(closed === undefined ? {} : { closed }),
            state: current.admitted,
            repeated,
          })

    const origin = (sender: SenderRef, relation: AcfOrigin.Relation, at: number): AcfOrigin.Info => ({
      kind: "agent",
      channel: AcfOrigin.channels.interlink,
      sender: { sessionID: sender.sessionID, identity: sender.identity },
      at,
      relation,
    })

    const metadata = (info: AcfOrigin.Info, marker?: SessionNotice.Marker) => ({
      source: "interlink",
      [AcfOrigin.NAMESPACE]: {
        [AcfOrigin.ORIGIN]: info,
        [AcfOrigin.INTERLINK]: {
          kind: info.relation?.kind ?? "message",
          ...(info.relation?.task === undefined ? {} : { task: info.relation.task }),
        },
      },
      ...(marker === undefined ? {} : { [SessionNotice.KEY]: marker }),
    })

    const inputPayload = (input: {
      readonly kind: "task" | "return" | "message"
      readonly sender: SenderRef
      readonly task?: ID
      readonly prompt: string
      readonly description?: string
      readonly delivery: SessionInbox.Delivery
      readonly at: number
    }): InterlinkSql.Payload => {
      const relation = { kind: input.kind, ...(input.task === undefined ? {} : { task: input.task }) }
      const from = InterlinkIdentity.label(input.sender.identity)
      return {
        type: "synthetic",
        text: `${InterlinkText.label({ kind: input.kind, from, task: input.task, at: input.at })}\n${input.prompt}`,
        description: input.description ?? `Interlink: ${input.kind} ${from}`,
        metadata: metadata(origin(input.sender, relation, input.at)),
        delivery: input.delivery,
        wake: true,
      }
    }

    const insert = (values: typeof Table.$inferInsert) =>
      db.insert(Table).values(values).onConflictDoNothing().run().pipe(Effect.orDie)

    /** An insert that reports whether it wrote: false when the unique sender triple or the ID already existed. */
    const inserted = (values: typeof Table.$inferInsert) =>
      db
        .insert(Table)
        .values(values)
        .onConflictDoNothing()
        .returning({ id: Table.id })
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((written) => written !== undefined),
        )

    const deliver: Interface["deliver"] = Effect.fn("AcfInterlink.deliver")(function* (input) {
      yield* ensure
      const delivery = input.delivery ?? (input.kind === "task" ? "queue" : "steer")
      const at = yield* now
      const id = SessionMessage.ID.create()
      const written = yield* Effect.uninterruptible(
        state.ordering.withLock(
          Effect.gen(function* () {
            if (input.kind === "task" && (yield* state.ordering.stopped(input.recipient)))
              return yield* new Refused({ message: InterlinkText.refusal.stopping })
            const won = yield* inserted({
              id,
              schema_version: InterlinkSql.SCHEMA_VERSION,
              kind: input.kind,
              task: input.kind === "task" ? null : (input.task ?? null),
              sender_session: input.sender.sessionID,
              sender_message: input.sender.messageID,
              sender_call: input.sender.callID,
              sender_identity: input.sender.identity,
              recipient_session: input.recipient,
              created: false,
              payload: inputPayload({
                kind: input.kind,
                sender: input.sender,
                task: input.kind === "task" ? id : input.task,
                prompt: input.prompt,
                description: input.description,
                delivery,
                at,
              }),
              admitted: "pending",
              state: input.kind === "task" ? OPEN : null,
              followups: 0,
              receipted: false,
              time_created: at,
            })
            // Counted only for the write that won the sender triple: a concurrent execution of the same call made
            // one effect, so it is one follow-up (SH-02).
            if (won && input.followup && input.task !== undefined)
              yield* db
                .update(Table)
                .set({ followups: sql`${Table.followups} + 1` })
                .where(and(eq(Table.id, input.task), eq(Table.state, OPEN)))
                .run()
                .pipe(Effect.orDie)
            return yield* admitInGate(input.recipient, id)
          }),
        ),
      )
      if (written === undefined) {
        // A concurrent execution of the same call won the unique sender triple (L-076): finish its row instead.
        const earlier = yield* byCall(input.sender)
        if (earlier !== undefined) return yield* resume(earlier)
      }
      if (written?.admitted === "undeliverable")
        return yield* new Refused({ message: InterlinkText.refusal.recipientGone(input.recipient) })
      return yield* receipt(written, false)
    })

    /** A task's state as one conditional write; returns whether this write closed it. */
    const closable = or(
      eq(Table.state, OPEN),
      eq(Table.state, "stopped"),
      and(eq(Table.state, "closed"), eq(Table.reason, "no return tool")),
    )

    // ---- §2.12 measurement --------------------------------------------------------------------------------------
    // One rule for every close (A1-04): a task's `models` are the distinct models the recipient's own assistant rows
    // served between the task's admission and its close, and `ends` its idle markers in that window. Both come from one
    // read of the recipient's rows, which also serves every open task of that recipient in `report`.

    /**
     * The recipient's rows after `since`, by the (session, type, seq) index: idle markers each, assistant rows by model
     * with the model's last position, which is all a task's model set needs (SH-01).
     */
    const timeline = Effect.fnUntraced(function* (recipient: SessionID, since: number, until?: number) {
      const served = sql<string | null>`json_extract(${SessionMessageTable.data}, '$.model.id')`
      const rows = yield* db
        .select({
          type: SessionMessageTable.type,
          model: served,
          last: sql<number>`max(${SessionMessageTable.seq})`,
        })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, recipient),
            inArray(SessionMessageTable.type, ["idle", "assistant"]),
            sql`${SessionMessageTable.seq} > ${since}`,
            until === undefined ? undefined : sql`${SessionMessageTable.seq} <= ${until}`,
          ),
        )
        .groupBy(
          SessionMessageTable.type,
          sql`CASE WHEN ${SessionMessageTable.type} = 'idle' THEN ${SessionMessageTable.seq} ELSE ${served} END`,
        )
        .all()
        .pipe(Effect.orDie)
      return {
        idle: rows.filter((item) => item.type === "idle").map((item) => item.last),
        models: rows
          .filter((item) => item.type === "assistant" && item.model !== null)
          .map((item) => ({ model: item.model!, last: item.last })),
      }
    })
    type Window = Effect.Success<ReturnType<typeof timeline>>
    type Admission = Pick<Row, "id" | "enqueued_seq" | "read_seq">

    /** What a closing write returns: the task, its parties and where its window starts. */
    const closing = {
      id: Table.id,
      recipient: Table.recipient_session,
      caller: Table.sender_session,
      enqueued_seq: Table.enqueued_seq,
      read_seq: Table.read_seq,
    }

    /** Where the task's window starts: its inbox enqueue, or its transcript position when it never waited. */
    const admission = (task: Pick<Row, "enqueued_seq" | "read_seq">) => task.enqueued_seq ?? task.read_seq

    const unknownMeasure = { ends: null, models: null }

    /**
     * A task's measurements from its recipient's window. A task never admitted has no window: both unknown. `models` is
     * the set of models served in the task's own window, sorted by name: a model belongs to it exactly when its last
     * position in the read is inside the window (SH-01; first-seen order is not recorded).
     */
    const measure = (window: Window, since: number | null) => {
      if (since === null) return unknownMeasure
      const models = window.models
        .filter((item) => item.last > since)
        .map((item) => item.model)
        .toSorted()
      return {
        ends: window.idle.filter((seq) => seq > since).length,
        models: models.length === 0 ? null : models,
      }
    }

    /**
     * Measurements for one recipient's tasks, from a single read starting at the earliest admission. A read that fails
     * (a malformed stored row, say) leaves them unknown and is logged: a measurement never decides whether a task
     * closes, a Stop included (migration reviewer, ISC 239).
     */
    const measured = Effect.fnUntraced(function* (recipient: SessionID, tasks: readonly Admission[], until?: number) {
      const starts = tasks.map(admission).filter((seq) => seq !== null)
      const window =
        starts.length === 0
          ? { idle: [], models: [] }
          : yield* timeline(recipient, Math.min(...starts), until).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("Interlink measurement not readable; recorded as unknown").pipe(
                      Effect.annotateLogs({ recipient, cause: Cause.pretty(cause) }),
                      Effect.as(undefined),
                    ),
              ),
            )
      return new Map(
        tasks.map((task) => [task.id, window === undefined ? unknownMeasure : measure(window, admission(task))]),
      )
    })

    /** Stores the measurements of tasks a close just decided, all held by one recipient. */
    const record = Effect.fnUntraced(function* (recipient: SessionID, closed: readonly Admission[], until?: number) {
      if (closed.length === 0) return
      const found = yield* measured(recipient, closed, until)
      yield* Effect.forEach(
        closed,
        (task) => db.update(Table).set(found.get(task.id)!).where(eq(Table.id, task.id)).run().pipe(Effect.orDie),
        { discard: true },
      )
    })

    /**
     * Closes the open tasks `where` selects and stores their measurements: the shape of every closure but a return.
     * `where` selects one recipient's tasks; `state = open` is added here, so a closure that lost a race writes nothing.
     * Every caller runs it inside one transaction (`atomically`), so the measurement read ends at the close (MF-04).
     */
    const closeTasks = (
      set: { readonly state: InterlinkSql.TaskState; readonly reason?: string; readonly time_closed: number },
      where: ReturnType<typeof and>,
    ) =>
      db
        .update(Table)
        .set(set)
        .where(and(where, eq(Table.state, OPEN)))
        .returning(closing)
        .all()
        .pipe(
          Effect.orDie,
          Effect.tap((closed) => (closed.length === 0 ? Effect.void : record(closed[0].recipient, closed))),
        )

    /** Withdraws inputs not yet read (or only those in `from`), with their payload. */
    const withdraw = (ids: ID | readonly ID[], from: readonly InterlinkSql.Admitted[] = live) =>
      db
        .update(Table)
        .set({ admitted: "withdrawn", payload: null })
        .where(
          and(
            typeof ids === "string" ? eq(Table.id, ids) : inArray(Table.id, [...ids]),
            inArray(Table.admitted, [...from]),
          ),
        )
        .run()
        .pipe(Effect.orDie, Effect.asVoid)

    /** `SessionInbox.cancel`'s own body, for a caller already in the recipient's gate; an entry already gone is fine. */
    const cancelInbox = (sessionID: SessionID, id: ID) =>
      bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID: id }).pipe(
        Effect.catchDefect((defect) =>
          defect instanceof SessionInbox.LifecycleConflict ? Effect.void : Effect.die(defect),
        ),
        Effect.asVoid,
      )

    const answer: Interface["answer"] = Effect.fn("AcfInterlink.answer")(function* (input) {
      yield* ensure
      const task = yield* row(input.task)
      if (task === undefined || task.kind !== "task")
        return yield* new Refused({ message: InterlinkText.refusal.unknownTask(input.task) })
      if (task.recipient_session !== input.sender.sessionID)
        return yield* new Refused({ message: InterlinkText.refusal.notHolder(input.task) })
      const caller = task.sender_session
      if (caller === null || (yield* store.get(caller)) === undefined)
        return yield* new Refused({ message: InterlinkText.refusal.callerDeleted(input.task) })
      const at = yield* now
      const id = SessionMessage.ID.create()
      const delivery = input.delivery ?? "steer"
      // The winner is decided here, with the return row, in one transaction.
      const won = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              // The window ends at this close (MF-04): the read shares the closing transaction, which holds the
              // database's only connection permit, so no recipient row commits between them. The returner is the
              // recipient, so its own response is in the window it measures.
              const current = (yield* row(input.task)) ?? task
              const measurement = (yield* measured(current.recipient_session, [current])).get(current.id)!
              const closed = yield* db
                .update(Table)
                .set({ state: "returned", return_id: id, time_closed: at, ...measurement })
                .where(and(eq(Table.id, input.task), eq(Table.kind, "task"), closable))
                .returning({ id: Table.id })
                .get()
                .pipe(Effect.orDie)
              if (closed === undefined) return false
              yield* insert({
                id,
                schema_version: InterlinkSql.SCHEMA_VERSION,
                kind: "return",
                task: input.task,
                sender_session: input.sender.sessionID,
                sender_message: input.sender.messageID,
                sender_call: input.sender.callID,
                sender_identity: input.sender.identity,
                recipient_session: caller,
                created: false,
                payload: inputPayload({
                  kind: "return",
                  sender: input.sender,
                  task: input.task,
                  prompt: input.prompt,
                  description: input.description,
                  delivery,
                  at,
                }),
                admitted: "pending",
                followups: 0,
                receipted: false,
                time_created: at,
              })
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      if (!won) return undefined
      const admitted = yield* Effect.uninterruptible(admitUnder(caller, id))
      return yield* receipt(admitted, false, true)
    })

    /** Whether a notice of this kind about this task was already decided for this recipient. */
    const told = Effect.fnUntraced(function* (task: ID, kind: InterlinkSql.Notice, recipient: SessionID) {
      const found = yield* db
        .select({ id: Table.id })
        .from(Table)
        .where(
          and(
            eq(Table.task, task),
            eq(Table.kind, "notice"),
            eq(Table.notice, kind),
            eq(Table.recipient_session, recipient),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      return found !== undefined
    })

    /** A harness notice row, decided once; its ID is allocated with the decision. */
    const notice = Effect.fnUntraced(function* (input: {
      readonly kind: InterlinkSql.Notice
      readonly recipient: SessionID
      readonly task: ID
      readonly text: string
      /** A passive stored notice: always steered, never waking, never a turn. */
      readonly passive: boolean
    }) {
      const at = yield* now
      const id = SessionMessage.ID.create()
      const info: AcfOrigin.Info = {
        kind: "system",
        channel: AcfOrigin.channels.interlink,
        at,
        relation: { kind: "notice", task: input.task },
      }
      const marker = input.passive ? { producer: "interlink", key: id, kind: "event" as const } : undefined
      yield* insert({
        id,
        schema_version: InterlinkSql.SCHEMA_VERSION,
        kind: "notice",
        notice: input.kind,
        task: input.task,
        recipient_session: input.recipient,
        created: false,
        payload: {
          type: "synthetic",
          text: `${InterlinkText.notice.label(input.task, at)}\n${input.text}`,
          description: `Interlink: ${input.kind}`,
          metadata: metadata(info, marker),
          delivery: "steer",
          wake: !input.passive,
        },
        admitted: "pending",
        followups: 0,
        time_created: at,
      })
      return id
    })

    /** Tells a party once: the notice is decided only if none of its kind exists for that task and recipient. */
    const tellOnce = Effect.fnUntraced(function* (input: Parameters<typeof notice>[0]) {
      if (yield* told(input.task, input.kind, input.recipient)) return undefined
      return { recipient: input.recipient, id: yield* notice(input) } satisfies Notified
    })

    const admitAll = (decided: readonly (Notified | undefined)[], collect?: Set<SessionID>) =>
      Effect.forEach(
        decided.filter((item) => item !== undefined),
        (item) => Effect.uninterruptible(admitUnder(item.recipient, item.id, collect)),
        { discard: true },
      )

    /**
     * §2.8 cancel, classified and acted on in the recipient's gate from the row and the current native presence.
     * Used by a caller's own cancel and by a caller's deletion; `notify` is the text a recipient that already read the
     * task is told.
     */
    /**
     * A winning cancel's withdrawal that did not finish (MF-05): the task is `cancelled` but its input still
     * `admitted`, as when a failure fell between the closing write and the native cancellation. Finished from the
     * durable evidence, in the recipient's gate, by a repeated cancel, the presence reconcile or boot. An input the
     * recipient read meanwhile was read cancelled, so it is told, as the cancel of a read task is.
     */
    const finishCancel = Effect.fnUntraced(function* (recipient: SessionID, current: Row) {
      const found = yield* presence(recipient, current.id)
      if (found.type === "transcript") {
        yield* settle(current.id, found)
        return yield* tellOnce({
          kind: "cancelled",
          recipient,
          task: current.id,
          text: InterlinkText.notice.cancelled(current.id),
          passive: false,
        })
      }
      if (found.type === "inbox") yield* cancelInbox(recipient, current.id)
      yield* withdraw(current.id)
      return undefined
    })

    const unfinishedCancel = (current: Row) =>
      current.kind === "task" && current.state === "cancelled" && current.admitted === "admitted"

    /** What a cancel decided: a noop changed no task (it may still have finished an earlier cancel's withdrawal). */
    type Withdrawal = { readonly type: "noop" | "closed"; readonly decided?: Notified }

    const withdrawIn = Effect.fnUntraced(function* (task: ID, close: { readonly reason?: string }, notify: string) {
      const first = yield* row(task)
      if (first === undefined) return { type: "noop" } satisfies Withdrawal
      const recipient = first.recipient_session
      return yield* SessionInbox.serialized(
        recipient,
        Effect.gen(function* () {
          const current = yield* row(task)
          if (current === undefined) return { type: "noop" } satisfies Withdrawal
          if (current.state !== OPEN) {
            if (!unfinishedCancel(current)) return { type: "noop" } satisfies Withdrawal
            const decided = yield* finishCancel(recipient, current)
            return { type: "noop", ...(decided === undefined ? {} : { decided }) } satisfies Withdrawal
          }
          if (current.admitted === "pending") {
            const found = yield* presence(recipient, task)
            if (found.type !== "absent") yield* settle(task, found)
          }
          const fresh = (yield* row(task))!
          const at = yield* now
          // The one conditional write that decides the cancel. A return does not take this gate and may close the task
          // between the read above and this write; only the write's winner withdraws, tells or reports a closure
          // (A1-02). A losing cancel changes nothing and its receipt says the task was already closed. It always runs
          // in a transaction with what it decides, so its measurement ends at the close (MF-04).
          const closeTask = closeTasks(
            { state: "cancelled", time_closed: at, ...(close.reason === undefined ? {} : { reason: close.reason }) },
            eq(Table.id, task),
          ).pipe(Effect.map((closed) => closed.length > 0))
          const outcome = (won: boolean): Withdrawal => ({ type: won ? "closed" : "noop" })
          if (fresh.admitted === "pending") {
            // No inbox entry. A new session's first task still under preparation is decided as a task only: the
            // first-task step settles its input from native presence (§2.4).
            const preparing = fresh.created && fresh.payload?.type === "user"
            const won = yield* atomically(
              Effect.gen(function* () {
                const won = yield* closeTask
                if (won && !preparing) yield* withdraw(task)
                return won
              }),
            )
            return outcome(won)
          }
          if (fresh.admitted === "admitted") {
            const won = yield* atomically(closeTask)
            if (!won) return outcome(won)
            // The native cancellation is its own transaction. If it does not happen, the task is `cancelled` with its
            // input `admitted`: a repeated cancel, the reconcile or boot finishes it (`finishCancel`).
            const decided = yield* finishCancel(recipient, fresh)
            return { type: "closed", ...(decided === undefined ? {} : { decided }) } satisfies Withdrawal
          }
          if (fresh.admitted === "read") {
            // The closure and its notice are decided together, so a closure always has its notice.
            const decided = yield* atomically(
              Effect.gen(function* () {
                if (!(yield* closeTask)) return undefined
                return yield* notice({ kind: "cancelled", recipient, task, text: notify, passive: false })
              }),
            )
            return decided === undefined
              ? ({ type: "noop" } satisfies Withdrawal)
              : ({ type: "closed", decided: { recipient, id: decided } } satisfies Withdrawal)
          }
          return outcome(yield* atomically(closeTask))
        }),
      )
    })

    const cancel: Interface["cancel"] = Effect.fn("AcfInterlink.cancel")(function* (input) {
      yield* ensure
      const task = yield* row(input.task)
      if (task === undefined || task.kind !== "task")
        return yield* new Refused({ message: InterlinkText.refusal.unknownTask(input.task) })
      if (task.sender_session !== input.sender.sessionID)
        return yield* new Refused({ message: InterlinkText.refusal.notCaller(input.task) })
      const decided = yield* Effect.uninterruptible(
        withdrawIn(input.task, {}, InterlinkText.notice.cancelled(input.task, input.reason)),
      )
      yield* admitAll([decided.decided])
      const after = yield* receipt(yield* row(input.task), false)
      return { ...after, kind: "cancel", task: input.task, closed: decided.type === "closed" }
    })
    /**
     * Whether the session's Location is built or booting, read without loading it: the same probe the global Instance
     * binding uses (`effect/app-node-builder.ts:16`), taken from the map this service holds, so it does not depend on
     * where the node is built. The Location-scoped binding has no `live` (`location-services.ts:87-92`).
     */
    const loaded = (session: SessionSchema.Info) =>
      RcMap.has(locations.rcMap, LocationServiceMap.canonical(session.location))

    /** CP-102 P-2 with the services it reads; a session or agent gone meanwhile keeps the stored facts. */
    const readIdentity = (session: SessionSchema.Info) =>
      ProfileIdentity.read(session.id).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(SessionStore.Service, store),
        Effect.catchTags({
          "Session.NotFoundError": () => Effect.succeed(InterlinkIdentity.stored(session)),
          "Session.AgentNotFoundError": () => Effect.succeed(InterlinkIdentity.stored(session)),
        }),
      )

    /** The session's own Location, loaded and with its plugins activated, and its agent there (if it still resolves). */
    const located = <A, E, R>(
      session: SessionSchema.Info,
      body: (agent: Agent.Info | undefined) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        yield* Plugin.awaitActivation
        return yield* body((yield* (yield* Agent.Service).select(session.agent)).info)
      }).pipe(
        instances.provide(session),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(session.id) })),
        ),
      )

    const identify: Interface["identify"] = Effect.fn("AcfInterlink.identify")(function* (session) {
      return yield* located(session, (agent) =>
        agent === undefined
          ? Effect.succeed({ identity: InterlinkIdentity.stored(session), missing: true })
          : // P-2 in the target's own settled Location (CP-102 `read`).
            Effect.map(readIdentity(session), (identity) => ({ identity, missing: false })),
      )
    })

    const reachable: Interface["reachable"] = Effect.fn("AcfInterlink.reachable")(function* (session) {
      return yield* located(session, (agent) =>
        agent === undefined
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              const snapshot = yield* (yield* Tool.Service).snapshot(
                Permission.merge(agent.permissions, session.permissions ?? []),
              )
              return snapshot.definitions.some((definition) => definition.name === InterlinkText.name)
            }),
      )
    })

    const projectOf = (projectID: string) =>
      projectService.list({ archived: true }).pipe(Effect.map((list) => list.find((item) => item.id === projectID)))

    // P-1 (CP-102 `forCall`) at tool execute entry, before any ask or wait: the issuing assistant header, frozen. Labels
    // use the agent ID (C-6), so no Location is provided here for the agent's display name.
    const sender: Interface["sender"] = Effect.fn("AcfInterlink.sender")(function* (context) {
      return yield* ProfileIdentity.forCall(context).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(SessionStore.Service, store),
        Effect.catchTags({
          "Session.NotFoundError": () =>
            Effect.fail(new Refused({ message: InterlinkText.refusal.unknown(context.sessionID) })),
          "ProfileIdentity.EvidenceError": (error) =>
            Effect.fail(new Refused({ message: InterlinkText.refusal.evidence(error.message) })),
        }),
      )
    })

    const field = (value: unknown, key: string) => {
      if (typeof value !== "object" || value === null) return undefined
      const found = (value as Record<string, unknown>)[key]
      return typeof found === "string" ? found : undefined
    }

    const firstLine = (text: string | undefined) => text?.split("\n", 1)[0]?.slice(0, 200)

    type ToolPart = Extract<SessionMessage.Assistant["content"][number], { readonly type: "tool" }>

    /** One stored message's tool parts, read through the store so inline content and `session_part` rows agree. */
    const toolParts = Effect.fnUntraced(function* (messageID: SessionMessage.ID) {
      const found = yield* store.messageWithRefs(messageID)
      if (found === undefined || found.message.type !== "assistant") return undefined
      return {
        sessionID: found.sessionID,
        parts: found.message.content.filter((part): part is ToolPart => part.type === "tool"),
      }
    })

    /**
     * The running `subagent` calls of the session's current assistant message. A stored running part has its input
     * but no metadata (progress is ephemeral, `session-event.ts:556`), so a call names its child only by its input's
     * `sessionID` (a reused child); a new child names its creating call by its `subagent_call` marker
     * (`subagent.ts:211`). Keyed by both. One indexed read of the latest assistant row, then that message.
     */
    const runningCalls = Effect.fnUntraced(function* (sessionID: SessionID) {
      const calls = new Map<string, { callID: string; first?: string }>()
      const latest = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (latest === undefined) return calls
      const read = yield* toolParts(latest.id)
      for (const part of read?.parts ?? []) {
        if (part.name !== "subagent" || part.state.status !== "running") continue
        const first = firstLine(field(part.state.input, "prompt"))
        const call = { callID: part.id, ...(first === undefined ? {} : { first }) }
        calls.set(`call:${part.id}`, call)
        const child = field(part.state.input, "sessionID")
        if (child !== undefined) calls.set(`session:${child}`, call)
      }
      return calls
    })

    /** The child's creating call, from its durable `subagent_call` marker. */
    const creatingCall = (child: SessionSchema.Info | undefined) => {
      const metadata = child?.metadata as Record<string, unknown> | undefined
      return field(metadata?.subagent_call, "callID")
    }

    const native: Interface["native"] = Effect.fn("AcfInterlink.native")(function* (sessionID, id) {
      // Candidate assistant rows of this session whose content holds a `subagent` part with that call or
      // notification ID, in either storage shape (`session_part` rows replace inline content), as
      // `SessionHistory.staleTools` filters (`history.ts:302–329`). This reads that session's assistant rows; it runs
      // only for an explicit `task` lookup. Rows JSON1 cannot read stay candidates and the decoder decides.
      const matches = (value: ReturnType<typeof sql>) => sql`(json_extract(${value}, '$.type') = 'tool'
        and json_extract(${value}, '$.name') = 'subagent'
        and (json_extract(${value}, '$.id') = ${id} or json_extract(${value}, '$.state.metadata.notificationID') = ${id}))`
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "assistant"),
            sql`case when exists (
              select 1 from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
            ) then exists (
              select 1 from ${SessionPartTable}
              where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
                and case when json_valid(${SessionPartTable.data}) then ${matches(sql`${SessionPartTable.data}`)} else 1 end
            ) else case when json_valid(${SessionMessageTable.data}) then exists (
              select 1 from json_each(${SessionMessageTable.data}, '$.content') as part
              where ${matches(sql`part.value`)}
            ) else 1 end end`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(20)
        .all()
        .pipe(Effect.orDie)
      const decoded = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows).pipe(
        Effect.orElseSucceed(() => [] as SessionMessage.MediaInfo[]),
      )
      const found = decoded
        .flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === "subagent" ? [{ messageID: message.id, part }] : [],
              )
            : [],
        )
        .find(
          (item) =>
            item.part.id === id ||
            (item.part.state.status !== "streaming" && field(item.part.state.metadata, "notificationID") === id),
        )
      if (found === undefined) return undefined
      const part = found.part
      const input = part.state.status === "streaming" ? undefined : part.state.input
      const metadata = part.state.status === "streaming" ? undefined : part.state.metadata
      const prompt = field(input, "prompt")
      const description = field(input, "description")
      const agent = field(input, "agent")
      // A running foreground call has no metadata yet; a call that created its child is named by the child's marker.
      const child =
        field(metadata, "sessionID") ??
        field(input, "sessionID") ??
        (yield* store.childOf(sessionID, { messageID: found.messageID, callID: part.id }))
      const notificationID = field(metadata, "notificationID")
      return {
        callID: part.id,
        messageID: found.messageID,
        status: field(metadata, "status") ?? part.state.status,
        ...(prompt === undefined ? {} : { prompt }),
        ...(description === undefined ? {} : { description }),
        ...(agent === undefined ? {} : { agent }),
        ...(child === undefined ? {} : { childID: child }),
        ...(notificationID === undefined ? {} : { notificationID }),
        // `subagent.ts:239–242`: only a call without `sessionID` creates a child and prefixes the harness line.
        created: field(input, "sessionID") === undefined,
      } satisfies NativeCall
    })
    const work: Interface["work"] = Effect.fn("AcfInterlink.work")(function* (sessionID) {
      const calls = yield* runningCalls(sessionID)
      const running = yield* Effect.forEach(
        (yield* jobs.live).filter(
          (job) =>
            job.status === "running" && job.recovery.kind === "subagent" && job.recovery.parentSessionID === sessionID,
        ),
        (job) =>
          Effect.gen(function* () {
            const recovery = job.recovery as Extract<Job.Recovery, { kind: "subagent" }>
            const info = yield* jobs.get(job.id)
            const child = yield* store.get(recovery.childSessionID)
            const creating = creatingCall(child)
            const call =
              calls.get(`session:${recovery.childSessionID}`) ??
              (creating === undefined ? undefined : calls.get(`call:${creating}`))
            return {
              sessionID: recovery.childSessionID,
              agent: recovery.agent,
              description: recovery.description,
              ...(info === undefined ? {} : { started: info.started_at }),
              ...(child === undefined ? {} : { activity: DateTime.toEpochMillis(child.time.updated) }),
              ...(call === undefined ? {} : call),
              ...(info?.notificationID === undefined ? {} : { notificationID: info.notificationID }),
            }
          }),
      )
      const owed = (yield* AttachedReturn.owed(jobs, db, sessionID)).map((record) => ({
        kind: record.recovery.kind,
        label:
          record.recovery.kind === "subagent"
            ? `${record.recovery.agent} ${record.recovery.childSessionID}: ${record.recovery.description}`
            : record.recovery.kind === "shell"
              ? record.recovery.command
              : record.id,
      }))
      return { running, owed }
    })

    const runningSessions: Interface["running"] = Effect.fn("AcfInterlink.running")(function* () {
      const ids = yield* execution.active
      const found = yield* Effect.forEach([...ids], (id) => store.get(id))
      return found.filter((session) => session !== undefined)
    })

    const children: Interface["children"] = Effect.fn("AcfInterlink.children")(function* (sessionID, limit) {
      const active = yield* execution.active
      const running = (yield* runningSessions()).filter((session) => session.parentID === sessionID).length
      const rows = yield* store.list({ parentID: sessionID, limit: limit + running, order: "desc" })
      return rows.filter((session) => !active.has(session.id)).slice(0, limit)
    })

    const roots: Interface["roots"] = (input) =>
      store.list(
        input.project === undefined
          ? { parentID: null, limit: input.limit, order: "desc" }
          : { parentID: null, limit: input.limit, order: "desc", project: Project.ID.make(input.project) },
      )

    const catalog: Interface["catalog"] = Effect.fn("AcfInterlink.catalog")(function* (where, agentID, profile) {
      return yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const agent = yield* (yield* Agent.Service).get(agentID)
        const models = yield* (yield* Model.Service).available()
        const available = new Set(models.map((model) => `${model.providerID}/${model.id}`))
        if (agent === undefined) return { agent, reachable: false, available }
        const snapshot = yield* (yield* Tool.Service).snapshot(agent.permissions)
        const reachable = snapshot.definitions.some((definition) => definition.name === InterlinkText.name)
        // CP-102 P-3 in this (current, activated) Location: passive first, then the profile preflight when it applies.
        // The passive read never preflights, so its only failure is the agent vanishing meanwhile: unverified.
        const read: ProfileIdentity.Catalog = yield* ProfileIdentity.catalog(agentID).pipe(
          Effect.catch(() => Effect.succeed({ state: "unavailable", reason: "catalog-unavailable" } as const)),
        )
        const profiles = read.state === "ready" ? read.profiles : []
        if (profiles.length === 0 || (profile !== undefined && !profiles.some((item) => item.alias === profile)))
          return { agent, read, reachable, available }
        const preflight = yield* ProfileIdentity.catalog(agentID, {
          activate: true,
          ...(profile === undefined ? {} : { profile }),
        }).pipe(
          Effect.map((value) => ({ selection: value.state === "ready" ? value.selection : undefined })),
          Effect.catch((error) => Effect.succeed({ problem: preflightProblem(error) })),
        )
        return { agent, read, reachable, available, ...preflight }
      }).pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical(where))),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(where.directory) })),
        ),
      )
    })

    const preflightProblem = (error: unknown) =>
      typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
        ? error.message
        : "the model could not be checked"

    const preflight: Interface["preflight"] = (directory) =>
      projectService
        .resolve(AbsolutePath.make(directory), { persist: false })
        .pipe(Effect.map((resolved) => resolved.id as string))

    /**
     * §2.4 step 5.4: the first task's settlement from native presence, under the Stop ordering lock and in the new
     * session's gate. A Stop or a cancel during the prompt's preparation decided the task; this settles the input.
     */
    const settleFirst = (sessionID: SessionID, id: ID, collect?: Set<SessionID>) =>
      state.ordering.withLock(
        SessionInbox.serialized(
          sessionID,
          Effect.gen(function* () {
            const current = yield* row(id)
            if (current === undefined || current.admitted !== "pending") return { row: current }
            const found = yield* presence(sessionID, id)
            if (current.state === OPEN) {
              if (found.type === "absent") {
                yield* undeliverable(id, "the first prompt failed")
                return { row: yield* row(id) }
              }
              yield* settle(id, found)
              const session = yield* store.get(sessionID)
              if (
                found.type === "inbox" &&
                session !== undefined &&
                !session.revert &&
                !(yield* state.ordering.stopped(sessionID))
              ) {
                if (collect === undefined) yield* execution.wake(sessionID)
                else collect.add(sessionID)
              }
              return { row: yield* row(id) }
            }
            if (found.type === "absent") {
              yield* withdraw(id)
              return { row: yield* row(id) }
            }
            if (found.type === "transcript") {
              yield* settle(id, found)
              if (current.state !== "cancelled") return { row: yield* row(id) }
              const notified = yield* notice({
                kind: "cancelled",
                recipient: sessionID,
                task: id,
                text: InterlinkText.notice.cancelled(id),
                passive: false,
              })
              return { row: yield* row(id), notify: notified }
            }
            if (current.state === "cancelled") {
              // Cancelled while it waited in the inbox: the cancellation body, in this gate; no notice.
              yield* cancelInbox(sessionID, id)
              yield* withdraw(id)
              return { row: yield* row(id) }
            }
            // Stopped: the input stays readable beside the Stop notice, with no wake.
            yield* settle(id, found)
            return { row: yield* row(id) }
          }),
        ),
      )

    /**
     * §2.4 steps 4-5 from the row's own retained facts, idempotently: the session under its pre-allocated ID unless it
     * exists, the first prompt (first admission wins by ID, so a repeat finds the first), then the settlement in the
     * new session's gate. Used by a first execution, by a re-executed call and at boot. A session that was created and
     * has since been deleted is never recreated.
     */
    const finishOnce = Effect.fnUntraced(function* (id: ID, collect?: Set<SessionID>) {
      const current = yield* row(id)
      // Only a pending first input needs finishing; anything else was already settled or refused.
      if (current === undefined || current.admitted !== "pending") return current
      const sessionID = current.recipient_session
      const create = current.payload?.create
      const exists = (yield* store.get(sessionID)) !== undefined
      if (!exists) {
        if (current.state === OPEN && current.created_at !== null) {
          // Created, then deleted: never recreated.
          yield* undeliverable(id, "deleted")
          return yield* row(id)
        }
        if (current.state !== OPEN || create === undefined || current.payload === null) {
          // Decided before its session existed (a cancel or a Stop), or deleted after: nothing is created.
          yield* withdraw(id)
          return yield* row(id)
        }
        // Top-level, under the pre-allocated ID; provenance stays out of session metadata, which children inherit.
        yield* sessions
          .create({
            id: sessionID,
            location: create.location,
            agent: Agent.ID.make(create.agent),
            ...(create.model === undefined ? {} : { model: create.model }),
          })
          .pipe(Effect.orDie)
      }
      // A task already decided has no prompt to run: after a restart its input is wherever the first preparation left
      // it, and the settlement below decides from that presence.
      if (current.state === OPEN && current.payload !== null)
        // Outside both locks: it takes the gate itself and its preparation awaits activation and prompt hooks.
        // The first task always queues and never wakes here.
        yield* sessions
          .prompt({
            sessionID,
            id,
            text: current.payload.text,
            metadata: current.payload.metadata,
            delivery: "queue",
            resume: false,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Interlink first task was not admitted", { sessionID, id }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
            ),
          )
      const settled = yield* Effect.uninterruptible(settleFirst(sessionID, id, collect))
      if (settled.notify !== undefined) yield* admitAll([{ recipient: sessionID, id: settled.notify }], collect)
      return settled.row
    })

    /**
     * One finisher per first task in this process (MF-01). A second finisher, from a re-executed call or boot, waits
     * for the running one, without any lock or gate, and then finishes from the row that one left: so a cancel or a
     * Stop decided during the first preparation is settled by that preparation's own outcome. One service per home
     * makes the process the whole scope; after a restart no earlier preparation can still admit.
     */
    const finishing = new Map<ID, Deferred.Deferred<void>>()
    const finishFirst = (current: Row, collect?: Set<SessionID>): Effect.Effect<Row | undefined> =>
      Effect.suspend(() => {
        const running = finishing.get(current.id)
        if (running !== undefined)
          return Deferred.await(running).pipe(Effect.andThen(Effect.suspend(() => finishFirst(current, collect))))
        const done = Deferred.makeUnsafe<void>()
        finishing.set(current.id, done)
        return finishOnce(current.id, collect).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              finishing.delete(current.id)
              return Deferred.succeed(done, undefined)
            }),
          ),
        )
      })

    const start: Interface["start"] = Effect.fn("AcfInterlink.start")(function* (input) {
      yield* ensure
      const at = yield* now
      const id = SessionMessage.ID.create()
      const sessionID = SessionSchema.ID.create()
      const payload = inputPayload({
        kind: "task",
        sender: input.sender,
        task: id,
        prompt: input.prompt,
        description: input.description,
        delivery: "queue",
        at,
      })
      // The row first, with its payload: a crash after this leaves a pending new-session task boot can settle.
      yield* insert({
        id,
        schema_version: InterlinkSql.SCHEMA_VERSION,
        kind: "task",
        sender_session: input.sender.sessionID,
        sender_message: input.sender.messageID,
        sender_call: input.sender.callID,
        sender_identity: input.sender.identity,
        recipient_session: sessionID,
        created: true,
        payload: {
          ...payload,
          type: "user",
          create: {
            location: input.location,
            agent: input.agent,
            ...(input.model === undefined ? {} : { model: input.model }),
          },
        },
        admitted: "pending",
        state: OPEN,
        followups: 0,
        receipted: false,
        time_created: at,
      })
      const written = yield* row(id)
      if (written === undefined || written.recipient_session !== sessionID) {
        const earlier = yield* byCall(input.sender)
        if (earlier !== undefined) return yield* resume(earlier)
        return yield* Effect.die(new Error("Interlink row vanished after its write"))
      }
      const settled = yield* finishFirst(written)
      if (settled?.admitted === "undeliverable")
        return yield* new Refused({ message: InterlinkText.refusal.firstFailed(sessionID) })
      return yield* receipt(settled, false)
    })

    /** A new-session task's first input: still to be created and prompted, or already decided. */
    const first = (current: Row) => current.created && current.payload?.type === "user"

    /**
     * Finishes a re-executed call's admission from its row (L-076). A new session's first task resumes on the first-task
     * path (A1-03): never as a synthetic, and never "deleted" for a session not yet created. Any outcome that did not
     * reach the recipient is refused with its reason, never reported as accepted.
     */
    const resume: Interface["resume"] = Effect.fn("AcfInterlink.resume")(function* (current) {
      const recipient = current.recipient_session
      const after =
        first(current) && current.admitted === "pending"
          ? yield* finishFirst(current)
          : yield* Effect.uninterruptible(admitUnder(recipient, current.id))
      if (after?.admitted === "undeliverable")
        return yield* new Refused({
          message:
            first(current) && after.admitted_reason !== "deleted"
              ? InterlinkText.refusal.firstFailed(recipient)
              : InterlinkText.refusal.recipientGone(recipient),
        })
      if (after?.admitted === "withdrawn")
        return yield* new Refused({ message: InterlinkText.refusal.withdrawn(current.id, recipient) })
      return yield* receipt(after, true, current.kind === "return" ? true : undefined)
    })

    const view = (row: Row): TaskView => ({
      id: row.id,
      state: row.state ?? OPEN,
      ...(row.reason === null ? {} : { reason: row.reason }),
      ...(row.sender_session === null ? {} : { caller: row.sender_session }),
      ...(row.sender_identity === null ? {} : { callerIdentity: row.sender_identity }),
      recipient: row.recipient_session,
      admitted: row.admitted,
      created: row.time_created,
      ...(row.time_closed === null ? {} : { closed: row.time_closed }),
      ...(row.payload?.description === undefined ? {} : { description: row.payload.description }),
      followups: row.followups,
    })

    const counted = Effect.fnUntraced(function* (where: ReturnType<typeof and>, limit: number) {
      if (!state.ready) return { items: [], total: 0 } satisfies Counted
      const items = yield* db
        .select()
        .from(Table)
        .where(where)
        .orderBy(desc(Table.time_created))
        .limit(limit)
        .all()
        .pipe(Effect.orDie)
      const totals = yield* db
        .select({ total: sql<number>`count(*)`, oldest: sql<number | null>`min(${Table.time_created})` })
        .from(Table)
        .where(where)
        .get()
        .pipe(Effect.orDie)
      return {
        items: items.map(view),
        total: totals?.total ?? 0,
        ...(totals?.oldest === null || totals?.oldest === undefined ? {} : { oldest: totals.oldest }),
      } satisfies Counted
    })

    const open = Effect.fn("AcfInterlink.view")(function* (
      sessionID: SessionID,
      options?: { readonly limit?: number },
    ) {
      const limit = options?.limit ?? 20
      return {
        sessionID,
        held: yield* counted(
          and(eq(Table.recipient_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")),
          limit,
        ),
        sent: yield* counted(
          and(eq(Table.sender_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")),
          limit,
        ),
      } satisfies View
    })

    const finished: Interface["finished"] = (sessionID, limit) =>
      state.ready
        ? db
            .select()
            .from(Table)
            .where(
              and(
                eq(Table.kind, "task"),
                isNotNull(Table.time_closed),
                or(eq(Table.recipient_session, sessionID), eq(Table.sender_session, sessionID)),
              ),
            )
            .orderBy(desc(Table.time_closed))
            .limit(limit)
            .all()
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows.map(view)),
            )
        : Effect.succeed([])

    const measurements: Interface["measurements"] = Effect.fn("AcfInterlink.measurements")(function* () {
      if (!state.ready) return []
      const rows = yield* db
        .select({
          id: Table.id,
          state: Table.state,
          reason: Table.reason,
          followups: Table.followups,
          ends: Table.ends,
          models: Table.models,
          created: Table.time_created,
          closed: Table.time_closed,
          recipient: Table.recipient_session,
          enqueued_seq: Table.enqueued_seq,
          read_seq: Table.read_seq,
        })
        .from(Table)
        .where(eq(Table.kind, "task"))
        .all()
        .pipe(Effect.orDie)
      const open = new Map<SessionID, (typeof rows)[number][]>()
      for (const item of rows) {
        if (item.state !== OPEN) continue
        const list = open.get(item.recipient)
        if (list === undefined) open.set(item.recipient, [item])
        else list.push(item)
      }
      const current = new Map<ID, ReturnType<typeof measure>>()
      for (const [recipient, tasks] of open)
        for (const [id, value] of yield* measured(recipient, tasks)) current.set(id, value)
      return rows.map((item) => ({
        state: item.state ?? OPEN,
        reason: item.reason,
        followups: item.followups,
        created: item.created,
        closed: item.closed,
        ...(current.get(item.id) ?? { ends: item.ends, models: item.models }),
      }))
    })

    /**
     * §2.7 "Exact text": the sender's body, byte-exact, from the first retained source of: the payload while unread,
     * the recipient's transcript message with that ID, the sender's own tool-call input. The first two hold the
     * harness label as their first line (`inputPayload`), which is not the sender's text and is cut.
     */
    const text: Interface["text"] = Effect.fnUntraced(function* (id: ID) {
      const current = yield* row(id)
      if (current === undefined) return undefined
      const body = (delivered: string) => delivered.slice(delivered.indexOf("\n") + 1)
      if (current.payload !== null) return body(current.payload.text)
      const stored = yield* store.message(id)
      if (stored !== undefined && stored.sessionID === current.recipient_session) {
        const message = stored.message
        if (message.type === "synthetic" || message.type === "user") return body(message.text)
      }
      if (current.sender_message === null || current.sender_call === null) return undefined
      const read = yield* toolParts(current.sender_message)
      if (read === undefined || read.sessionID !== current.sender_session) return undefined
      const part = read.parts.find((item) => item.id === current.sender_call && item.name === InterlinkText.name)
      if (part === undefined || part.state.status === "streaming") return undefined
      return field(part.state.input, "prompt")
    })

    // ---- §2.13 limits -------------------------------------------------------------------------------------------

    const limits = InterlinkLimits.make(settings.pairLimit)

    /**
     * The sender's current native turn (§2.13), in one read: its latest idle marker, and the counted sends (tasks and
     * messages that were not refused) whose issuing assistant row comes after that marker, by transcript position.
     * Before the table exists nothing was ever sent, so only the marker is read.
     */
    const turnOf = (sender: SessionID) => {
      const idle = db
        .select({ seq: sql<number>`max(${SessionMessageTable.seq})` })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sender), eq(SessionMessageTable.type, "idle")))
      if (!state.ready)
        return idle.get().pipe(
          Effect.orDie,
          Effect.map((result) => ({ idle: result?.seq ?? null, count: 0 })),
        )
      return db
        .select({ idle: sql<number | null>`(${idle})`, count: sql<number>`count(*)` })
        .from(Table)
        .innerJoin(
          SessionMessageTable,
          and(eq(SessionMessageTable.id, Table.sender_message), eq(SessionMessageTable.session_id, sender)),
        )
        .where(
          and(
            eq(Table.sender_session, sender),
            inArray(Table.kind, ["task", "message"]),
            sql`${Table.admitted} != 'undeliverable'`,
            sql`${SessionMessageTable.seq} > coalesce((${idle}), -1)`,
          ),
        )
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((result) => ({ idle: result?.idle ?? null, count: result?.count ?? 0 })),
        )
    }

    /**
     * How the reset ask ended. An explicit Reject is a decline (a defect, ending the step) or a decline with feedback;
     * a no-reply decline, an interruption or anything else is not a Reject and leaves no latch (GPT M-07).
     */
    const outcome = (exit: Exit.Exit<unknown, unknown>): "allowed" | "rejected" | "other" => {
      if (Exit.isSuccess(exit)) return "allowed"
      const error = Cause.squash(exit.cause)
      if (error instanceof Permission.DeclinedError) return "rejected"
      const tagged = typeof error === "object" && error !== null ? (error as { _tag?: unknown; error?: unknown }) : {}
      if (tagged._tag === "Tool.Error" && tagged.error instanceof Permission.CorrectedError) return "rejected"
      return "other"
    }

    const gates: Interface["counted"] = (input, ask, send, receiptOf) =>
      Effect.gen(function* () {
        const current = yield* turnOf(input.sender)
        const perTurn = input.perTurn ?? settings.perTurn
        if (current.count >= perTurn) return yield* new Refused({ message: InterlinkText.refusal.perTurn(perTurn) })
        const turn = String(current.idle ?? -1)
        const at = yield* now
        const recipient = input.recipient
        if (recipient === undefined) {
          // A send that starts a new session: its pair is new, so the task is that pair's first exchange.
          const value = yield* send(false)
          const sent = receiptOf(value)
          if (
            !sent.repeated &&
            limits.enter({ sender: input.sender, recipient: sent.recipient, turn, at }).type === "pass"
          )
            limits.record(input.sender, sent.recipient, {
              id: sent.id,
              kind: sent.kind,
              from: input.sender,
              at,
              first: input.first,
            })
          return value
        }
        const gate = limits.enter({ sender: input.sender, recipient, turn, at })
        if (gate.type === "rejected")
          return yield* new Refused({ message: InterlinkText.refusal.resetRejected(recipient) })
        if (gate.type === "asking")
          return yield* new Refused({ message: InterlinkText.refusal.resetPending(recipient) })
        // The run whose slot this send holds: the pass's, or the new run an Allow starts.
        const slot = { generation: gate.type === "pass" ? gate.generation : 0 }
        if (gate.type === "ask")
          yield* ask({
            pair: [input.sender, recipient],
            count: gate.count,
            limit: limits.limit,
            since: gate.since,
            sender: input.sender,
            recent: gate.recent,
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                slot.generation =
                  limits.settle({ sender: input.sender, recipient, turn, at, outcome: outcome(exit) }) ?? 0
              }),
            ),
          )
        const value = yield* send(gate.type === "ask").pipe(
          Effect.onError(() => Effect.sync(() => limits.release(input.sender, recipient, slot.generation))),
        )
        const sent = receiptOf(value)
        if (sent.repeated) limits.release(input.sender, recipient, slot.generation)
        else
          limits.record(input.sender, recipient, {
            id: sent.id,
            kind: sent.kind,
            from: input.sender,
            at,
            first: input.first,
          })
        return value
      })

    const confirm: Interface["confirm"] = (id) =>
      state.ready
        ? db
            .update(Table)
            .set({ receipted: true })
            .where(and(eq(Table.id, id), eq(Table.receipted, false)))
            .run()
            .pipe(Effect.orDie, Effect.asVoid)
        : Effect.void

    // ---- §2.7 reply tool withdrawn -----------------------------------------------------------------------------

    const holding = (sessionID: SessionID) =>
      db
        .select({ id: Table.id })
        .from(Table)
        .where(and(eq(Table.recipient_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")))
        .all()
        .pipe(Effect.orDie)

    const replyTool: Interface["replyTool"] = Effect.fn("AcfInterlink.replyTool")(function* (sessionID, known) {
      if (!state.ready) return
      if ((yield* holding(sessionID)).length === 0) return
      const sees =
        known ??
        (yield* Effect.gen(function* () {
          const session = yield* store.get(sessionID)
          // A deleted holder is handled by the deletion rules.
          if (session === undefined) return true
          // A Location that cannot be read now is not evidence the tool was withdrawn.
          return yield* reachable(session).pipe(Effect.orElseSucceed(() => true))
        }))
      if (sees) return
      const at = yield* now
      // In the holder's gate, so no admission of these inputs falls between the decision and the withdrawal.
      const decided = yield* SessionInbox.serialized(
        sessionID,
        db
          .transaction(
            () =>
              Effect.gen(function* () {
                const closed = yield* closeTasks(
                  { state: "closed", reason: "no return tool", time_closed: at },
                  and(eq(Table.recipient_session, sessionID), eq(Table.kind, "task")),
                )
                if (closed.length === 0) return []
                yield* withdraw(
                  closed.map((item) => item.id),
                  ["pending"],
                )
                return yield* Effect.forEach(closed, (item) =>
                  item.caller === null
                    ? Effect.succeed(undefined)
                    : tellOnce({
                        kind: "unanswerable",
                        recipient: item.caller,
                        task: item.id,
                        text: InterlinkText.notice.noReturnTool(item.id),
                        passive: false,
                      }),
                )
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie),
      )
      yield* admitAll(decided)
    })

    // ---- §2.10 presence reconcile ------------------------------------------------------------------------------

    const reconcileIn = Effect.fnUntraced(function* (sessionID: SessionID, collect?: Set<SessionID>) {
      if (!state.ready) return [] as ID[]
      const result = yield* SessionInbox.serialized(
        sessionID,
        Effect.gen(function* () {
          const readmitted: ID[] = []
          const decided: Notified[] = []
          const session = yield* store.get(sessionID)
          if (session === undefined) return { readmitted, decided }
          // Re-admit: still `admitted` (not read, not withdrawn) yet absent from both inbox and transcript, so a
          // revert deleted it. Once, under its original ID, in original order.
          const admitted = yield* db
            .select()
            .from(Table)
            .where(and(eq(Table.recipient_session, sessionID), eq(Table.admitted, "admitted")))
            .orderBy(asc(Table.enqueued_seq))
            .all()
            .pipe(Effect.orDie)
          for (const current of admitted) {
            if (unfinishedCancel(current)) {
              // A cancel won but its withdrawal did not finish (MF-05): finish it; a cancelled input is never re-admitted.
              const told = yield* finishCancel(sessionID, current)
              if (told !== undefined) decided.push(told)
              continue
            }
            if ((yield* presence(sessionID, current.id)).type !== "absent") continue
            const payload = current.payload
            if (payload === null) {
              yield* undeliverable(current.id, "no stored input")
              continue
            }
            const marker = SessionNotice.marker(payload.metadata)
            const item =
              payload.type === "user"
                ? {
                    type: "user" as const,
                    payload: SessionInbox.UserPayload.make({ text: payload.text, metadata: payload.metadata }),
                    delivery: payload.delivery,
                  }
                : {
                    type: "synthetic" as const,
                    payload: SessionInbox.SyntheticPayload.make({
                      text: payload.text,
                      description: payload.description,
                      metadata: payload.metadata,
                    }),
                    delivery: marker === undefined ? payload.delivery : ("steer" as const),
                  }
            const ok = yield* inbox.admit({ id: current.id, sessionID, item }).pipe(
              Effect.as(true),
              Effect.catchTag("SessionInbox.LifecycleConflict", () => Effect.succeed(false)),
            )
            if (!ok) {
              yield* undeliverable(current.id, "conflicting input")
              continue
            }
            const after = yield* presence(sessionID, current.id)
            if (after.type !== "inbox") continue
            yield* db
              .update(Table)
              .set({ enqueued_seq: after.seq })
              .where(and(eq(Table.id, current.id), eq(Table.admitted, "admitted")))
              .run()
              .pipe(Effect.orDie)
            readmitted.push(current.id)
            if (collect !== undefined && payload.wake && !session.revert) collect.add(sessionID)
          }
          // Close: an open task whose read input is gone from the transcript was undone.
          const reads = yield* db
            .select()
            .from(Table)
            .where(
              and(
                eq(Table.recipient_session, sessionID),
                eq(Table.kind, "task"),
                eq(Table.state, OPEN),
                eq(Table.admitted, "read"),
              ),
            )
            .all()
            .pipe(Effect.orDie)
          for (const current of reads) {
            if ((yield* presence(sessionID, current.id)).type !== "absent") continue
            const at = yield* now
            const told = yield* db
              .transaction(
                () =>
                  Effect.gen(function* () {
                    const closed = yield* closeTasks(
                      { state: "closed", reason: "undo", time_closed: at },
                      eq(Table.id, current.id),
                    )
                    if (closed.length === 0 || current.sender_session === null) return undefined
                    return yield* tellOnce({
                      kind: "closed",
                      recipient: current.sender_session,
                      task: current.id,
                      text: InterlinkText.notice.undone(current.id),
                      passive: false,
                    })
                  }),
                { behavior: "immediate" },
              )
              .pipe(Effect.orDie)
            if (told !== undefined) decided.push(told)
          }
          return { readmitted, decided }
        }),
      )
      yield* admitAll(result.decided, collect)
      return result.readmitted
    })

    const reconcile: Interface["reconcile"] = (sessionID) => reconcileIn(sessionID)

    // ---- §2.8 deletion -------------------------------------------------------------------------------------------

    const deleted: Interface["deleted"] = Effect.fn("AcfInterlink.deleted")(function* (sessionID) {
      limits.drop(sessionID)
      if (!state.ready) return
      const at = yield* now
      // A recipient deleted: its open tasks close `closed (deleted)`, unread inputs become undeliverable with the
      // payload cleared, and the callers are told.
      const decided = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              // The deleted session's rows are gone, so its window is empty and its tasks' models unknown.
              const closed = yield* closeTasks(
                { state: "closed", reason: "deleted", time_closed: at },
                and(eq(Table.recipient_session, sessionID), eq(Table.kind, "task")),
              )
              yield* db
                .update(Table)
                .set({ admitted: "undeliverable", admitted_reason: "deleted", payload: null })
                .where(and(eq(Table.recipient_session, sessionID), inArray(Table.admitted, live)))
                .run()
                .pipe(Effect.orDie)
              return yield* Effect.forEach(closed, (item) =>
                item.caller === null || item.caller === sessionID
                  ? Effect.succeed(undefined)
                  : tellOnce({
                      kind: "closed",
                      recipient: item.caller,
                      task: item.id,
                      text: InterlinkText.notice.recipientDeleted(item.id),
                      passive: false,
                    }),
              )
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      // A caller deleted: its open tasks are cancelled as by a cancel; a recipient that already read one is told.
      const sent = yield* db
        .select({ id: Table.id })
        .from(Table)
        .where(and(eq(Table.sender_session, sessionID), eq(Table.kind, "task"), eq(Table.state, OPEN)))
        .all()
        .pipe(Effect.orDie)
      const withdrawn = yield* Effect.forEach(sent, (item) =>
        Effect.uninterruptible(
          withdrawIn(item.id, { reason: "caller deleted" }, InterlinkText.notice.callerDeleted(item.id)),
        ).pipe(Effect.map((result) => result.decided)),
      )
      yield* admitAll([...decided, ...withdrawn])
    })

    // ---- §2.8 Stop capture ---------------------------------------------------------------------------------------

    const captureStop: Interface["captureStop"] = Effect.fn("AcfInterlink.captureStop")(function* (sessionID) {
      if (!state.ready) return undefined
      const held = yield* db
        .select({ id: Table.id })
        .from(Table)
        .where(and(eq(Table.recipient_session, sessionID), eq(Table.kind, "task"), eq(Table.state, OPEN)))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows.map((item) => item.id)),
        )
      // Tasks the stopped session sent change nothing: their recipients keep working, and a return wakes it (§2.8).
      if (held.length === 0) return undefined
      const commit = Effect.gen(function* () {
        const at = yield* now
        return yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const decided: Notified[] = []
                const closed = yield* closeTasks({ state: "stopped", time_closed: at }, inArray(Table.id, held))
                for (const item of closed) {
                  if (item.caller === null) continue
                  const id = yield* notice({
                    kind: "stopped",
                    recipient: item.caller,
                    task: item.id,
                    text: InterlinkText.notice.stopped(item.id, at),
                    passive: false,
                  })
                  decided.push({ recipient: item.caller, id })
                }
                if (closed.length > 0) {
                  const id = yield* notice({
                    kind: "stopped-tasks",
                    recipient: sessionID,
                    task: closed[0].id,
                    text: InterlinkText.notice.stoppedTasks(closed.map((item) => item.id)),
                    passive: true,
                  })
                  decided.push({ recipient: sessionID, id })
                }
                return decided
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie)
      })
      return { held, commit, notify: (decided) => admitAll(decided) } satisfies StopClosure
    })

    // ---- §2.14 boot ------------------------------------------------------------------------------------------------

    /** §2.14 receipt check: the row's own evidence that it was admitted, against the sender's tool part. */
    const receiptCheck = Effect.fnUntraced(function* (id: ID, collect: Set<SessionID>) {
      const current = yield* row(id)
      if (current === undefined || current.receipted !== false) return
      if (current.admitted === "admitted" || current.admitted === "read") {
        const sender = current.sender_session
        const read =
          current.sender_message === null || current.sender_call === null
            ? undefined
            : yield* toolParts(current.sender_message)
        const part = read?.parts.find((item) => item.id === current.sender_call)
        const success =
          part !== undefined && part.state.status === "completed" && field(part.state.metadata, "id") === current.id
        if (!success && sender !== null) {
          const told = yield* tellOnce({
            kind: "delivered-before-restart",
            recipient: sender,
            task: current.id,
            text: InterlinkText.notice.deliveredBeforeRestart(current.id),
            passive: true,
          })
          yield* admitAll([told], collect)
        }
      }
      // A refused or still-pending input makes no receipt claim; either way the row is settled for the check.
      if (current.admitted !== "pending") yield* confirm(current.id)
    })

    /**
     * The stage's work in priority order: party checks and deletions; the presence reconcile and lost admissions;
     * decided notices; the receipt check. Every step re-reads its evidence when it runs and writes conditionally, so a
     * rerun after recovery is safe. Only rows from before this boot are touched.
     */
    const stage = Effect.fnUntraced(function* (collect: Set<SessionID>, before: number) {
      const rows = yield* db
        .select()
        .from(Table)
        .where(and(sql.raw(InterlinkSql.LIVE), sql`${Table.time_created} < ${before}`))
        .all()
        .pipe(Effect.orDie)
      if (rows.length === 0) return true
      const uncreated = (item: Row) => item.created && item.created_at === null && item.admitted === "pending"
      // 1. Party checks and deletions.
      const parties = new Set<SessionID>()
      for (const item of rows) {
        if (item.kind !== "task" || item.state !== OPEN) continue
        if (!uncreated(item)) parties.add(item.recipient_session)
        if (item.sender_session !== null) parties.add(item.sender_session)
      }
      for (const id of parties) {
        if ((yield* store.get(id)) === undefined) yield* deleted(id)
      }
      // 2. New-session tasks, the presence reconcile, then lost admissions.
      for (const item of rows.filter(uncreated)) {
        const current = yield* row(item.id)
        if (current !== undefined && (yield* store.get(item.recipient_session)) === undefined)
          yield* finishFirst(current, collect)
      }
      const recipients = new Set(rows.filter((item) => item.kind !== "notice").map((item) => item.recipient_session))
      for (const id of recipients) {
        yield* reconcileIn(id, collect)
        for (const item of rows.filter((entry) => entry.recipient_session === id && entry.kind !== "notice")) {
          if (item.admitted !== "pending") continue
          if (item.created) {
            // Created, but its first prompt may never have run (a crash between the two): finish it, idempotently.
            const current = yield* row(item.id)
            if (current !== undefined && current.created_at !== null && current.admitted === "pending")
              yield* finishFirst(current, collect)
            continue
          }
          yield* Effect.uninterruptible(admitUnder(id, item.id, collect))
        }
      }
      // 3. Decided notices not yet admitted.
      for (const item of rows.filter((entry) => entry.kind === "notice" && entry.admitted === "pending")) {
        yield* Effect.uninterruptible(admitUnder(item.recipient_session, item.id, collect))
      }
      // 4. The receipt check.
      for (const item of rows.filter((entry) => entry.receipted === false)) {
        yield* receiptCheck(item.id, collect)
      }
      return true
    })

    /** This boot: its start, the stage it began and the wakes that stage collects, for `afterRecovery`. */
    const started: {
      at: number
      stage?: Fiber.Fiber<boolean>
      wakes: Set<SessionID>
    } = { at: 0, wakes: new Set() }

    /**
     * §2.14: the stage runs in its own fiber, in this service's scope, and boot waits for it at most `bootStageMs`
     * (MF-02). The bound is on the whole stage, including waits on a held gate or a first preparation inside it: at the
     * bound boot returns and native recovery proceeds, while the stage runs on. Nothing is interrupted; every step
     * re-reads its evidence and writes conditionally, so finishing later is safe. `afterRecovery` waits for it.
     */
    const boot: Interface["boot"] = Effect.gen(function* () {
      const wakes = new Set<SessionID>()
      started.at = yield* now
      started.wakes = wakes
      started.stage = undefined
      if (!state.ready) return { complete: true, wakes }
      const fiber = yield* stage(wakes, started.at).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Interlink boot stage failed; native recovery continues").pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                Effect.as(false),
              ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      started.stage = fiber
      if (settings.bootStageMs <= 0) return { complete: false, wakes }
      const done = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(Duration.millis(settings.bootStageMs)))
      return { complete: Option.isSome(done) && done.value, wakes }
    })

    /**
     * The reply-tool check (§2.7) for every holder of an open task whose Location is loaded; a cold holder is checked
     * at its next send instead, so nothing here loads a Location. `LIVE` is the partial index's own predicate, which
     * SQLite needs as a literal term to use that index; `kind = task AND state = open` already implies it.
     */
    const loadedHolders = Effect.gen(function* () {
      const holders = yield* db
        .selectDistinct({ id: Table.recipient_session })
        .from(Table)
        .where(and(sql.raw(InterlinkSql.LIVE), eq(Table.kind, "task"), eq(Table.state, OPEN)))
        .all()
        .pipe(Effect.orDie)
      for (const holder of holders) {
        const session = yield* store.get(holder.id)
        if (session === undefined || !(yield* loaded(session))) continue
        yield* replyTool(holder.id)
      }
    })

    const afterRecovery: Interface["afterRecovery"] = Effect.fn("AcfInterlink.afterRecovery")(function* (result) {
      if (!state.ready) return
      const wakes = new Set(result.wakes)
      if (!result.complete) {
        // The stage boot began runs on past its bound; wait for it, then rerun it once if it failed.
        const finished = started.stage === undefined ? false : yield* Fiber.join(started.stage)
        for (const id of started.wakes) wakes.add(id)
        if (!finished) yield* stage(wakes, started.at)
      }
      // The reply-tool check for holders whose Location recovery loaded; any other holder is checked at its next send.
      yield* loadedHolders
      // Wake each idle recipient of an input this boot admitted, under the wake rule (§2.5).
      for (const id of wakes) {
        if (yield* execution.isActive(id)) continue
        const session = yield* store.get(id)
        if (session === undefined || session.revert || (yield* state.ordering.stopped(id))) continue
        yield* execution.wake(id)
      }
    })

    // ---- The committed-stream subscriber ----------------------------------------------------------------------

    /** Steps taken after a native event commits; each failure is logged and isolated, never stalling the stream. */
    const handle = (event: Bus.SubscribePayload<typeof watched>) =>
      Effect.gen(function* () {
        if (event.type === SessionEvent.InboxEnqueued.type) {
          // A user-channel input resets that session's pair counts (§2.13); a retried admission publishes nothing.
          const item = event.data.item
          if (item.type !== "user") return
          const origin = AcfOrigin.read(item.payload.metadata)
          if (origin?.kind === "user" && origin.channel === AcfOrigin.channels.tui)
            limits.reset(event.data.sessionID, yield* now)
          return
        }
        if (event.type === SessionEvent.InboxCancelled.type) {
          // A withdrawal by another client: the projector closed the task; its caller is told here, once (§2.8).
          if (!state.ready) return
          const current = yield* row(event.data.inboxID)
          if (
            current === undefined ||
            current.kind !== "task" ||
            current.state !== "cancelled" ||
            current.reason !== "withdrawn by user" ||
            current.sender_session === null
          )
            return
          // Its measurements, up to the withdrawal itself: the projector writes no measurement (one UPDATE, no reads).
          if (current.ends === null) yield* record(current.recipient_session, [current], event.durable.seq)
          const told = yield* tellOnce({
            kind: "closed",
            recipient: current.sender_session,
            task: current.id,
            text: InterlinkText.notice.withdrawn(current.id),
            passive: false,
          })
          yield* admitAll([told])
          return
        }
        if (event.type === SessionEvent.Deleted.type) return yield* deleted(event.data.sessionID)
        if (event.type === SessionEvent.RevertEvent.Committed.type) {
          yield* reconcile(event.data.sessionID)
          return
        }
        if (event.type === SessionEvent.AgentSelected.type) return yield* replyTool(event.data.sessionID)
        // Agent definitions changed in some Location: check holders whose Location is loaded.
        if (state.ready) yield* loadedHolders
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError("Interlink lifecycle step failed", { type: event.type }).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
        ),
      )

    yield* bus.subscribe(watched).pipe(Stream.runForEach(handle), Effect.forkScoped({ startImmediately: true }))
    return Service.of({
      enabled: settings.enabled,
      settings,
      order: (ordering) =>
        Effect.sync(() => {
          state.ordering = ordering
        }),
      session: (sessionID) => store.get(sessionID),
      sender,
      stored: readIdentity,
      work,
      native,
      children,
      running: runningSessions,
      roots,
      project: projectOf,
      projects: () => projectService.list(),
      identify,
      reachable,
      catalog,
      preflight,
      start,
      live: loaded,
      resume,
      byCall,
      row,
      deliver,
      answer,
      cancel,
      view: open,
      finished,
      measurements,
      text,
      counted: gates,
      confirm,
      replyTool,
      reconcile,
      deleted,
      captureStop,
      boot,
      afterRecovery,
    })
  })

/**
 * The three inline projectors (§2.10). Each is one conditional `UPDATE` keyed by the event's ID, with no payload
 * decode, and none issues SQL before the table exists: a failure here would abort the publishing transaction and
 * stall that session's inbox, ICM's stored notices included.
 */
const project = (db: DB, bus: Bus.Interface, state: { readonly ready: boolean }) =>
  Effect.gen(function* () {
    yield* bus.project(SessionEvent.InboxDelivered, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({ admitted: "read", read_seq: event.durable.seq, payload: null, time_read: event.created ?? null })
            .where(and(eq(Table.id, event.data.inboxID), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie, Effect.asVoid)
        : Effect.void,
    )
    // A withdrawal by another client closes the task only when the entry is that task's own input, and only if
    // Interlink's own cancel had not closed it first; the task row is its own input's row, so it is the same UPDATE.
    yield* bus.project(SessionEvent.InboxCancelled, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({
              admitted: "withdrawn",
              payload: null,
              state: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN 'cancelled' ELSE ${Table.state} END`,
              reason: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN 'withdrawn by user' ELSE ${Table.reason} END`,
              time_closed: sql`CASE WHEN ${Table.kind} = 'task' AND ${Table.state} = 'open' THEN ${event.created ?? null} ELSE ${Table.time_closed} END`,
            })
            .where(and(eq(Table.id, event.data.inboxID), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie, Effect.asVoid)
        : Effect.void,
    )
    yield* bus.project(SessionEvent.Created, (event) =>
      state.ready
        ? db
            .update(Table)
            .set({ created_at: event.created ?? 0 })
            .where(
              and(
                eq(Table.recipient_session, event.data.sessionID),
                eq(Table.created, true),
                sql`${Table.created_at} IS NULL`,
              ),
            )
            .run()
            .pipe(Effect.orDie, Effect.asVoid)
        : Effect.void,
    )
  })

/** The disabled service: registers nothing, writes nothing, reads nothing. */
const disabled = Effect.gen(function* () {
  const none = <A>(value: A) => Effect.succeed(value)
  const refuse = Effect.fail(new Refused({ message: InterlinkText.refusal.disabled }))
  return Service.of({
    enabled: false,
    settings: defaults,
    order: () => Effect.void,
    session: () => none(undefined),
    sender: () => refuse,
    stored: (session) => none(InterlinkIdentity.stored(session)),
    work: () => none({ running: [], owed: [] }),
    native: () => none(undefined),
    children: () => none([]),
    running: () => none([]),
    roots: () => none([]),
    project: () => none(undefined),
    projects: () => none([]),
    identify: () => refuse,
    reachable: () => refuse,
    catalog: () => refuse,
    preflight: () => none(undefined),
    start: () => refuse,
    live: () => none(false),
    resume: () => Effect.die(new Error("Interlink is disabled")),
    byCall: () => none(undefined),
    row: () => none(undefined),
    deliver: () => refuse,
    answer: () => refuse,
    cancel: () => refuse,
    view: (sessionID) => none({ sessionID, held: { items: [], total: 0 }, sent: { items: [], total: 0 } }),
    finished: () => none([]),
    measurements: () => none([]),
    text: () => none(undefined),
    counted: (_input, _ask, send) => send(false),
    confirm: () => Effect.void,
    replyTool: () => Effect.void,
    reconcile: () => none([]),
    deleted: () => Effect.void,
    captureStop: () => none(undefined),
    boot: none({ complete: true, wakes: new Set() }),
    afterRecovery: () => Effect.void,
  })
})

const deps = [
  Database.node,
  Bus.node,
  SessionStore.node,
  SessionExecution.node,
  SessionInbox.node,
  Instance.node,
  Project.node,
  Job.node,
  Session.node,
  LocationServiceMap.node,
] as const

/** The managed service path supplies the enabling settings (§2.1); every other entrypoint gets the disabled node. */
export function configured(input?: Partial<Settings>) {
  const settings = { ...defaults, ...input }
  return makeGlobalNode({
    service: Service,
    layer: Layer.effect(Service, settings.enabled ? make(settings) : disabled),
    deps,
  })
}

export const node = configured()
