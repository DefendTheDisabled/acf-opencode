export * as AcfInterlink from "./service.js"

import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm"
import { Cause, Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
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
import { InterlinkIdentity } from "./identity.js"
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
  readonly identity: AcfOrigin.Identity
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
  readonly callerIdentity?: AcfOrigin.Identity
  readonly recipient: SessionID
  readonly admitted: InterlinkSql.Admitted
  readonly created: number
  readonly closed?: number
  readonly description?: string
  readonly followups: number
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

/** A target read in its own loaded Location, after its plugins have activated (§2.3 send step 1.3–1.4). */
export interface Inspection {
  /** P-2: the current selection and profile membership. */
  readonly identity: AcfOrigin.Identity
  /** The recorded agent no longer resolves in the target's project. */
  readonly missing: boolean
  /** D-21: whether the target's agent would be shown `interlink`, by the exact whole-tool check. */
  readonly reachable: boolean
}

/** A new session's target, read in its project's Location after activation (P-3, §2.4 step 3). */
export interface Catalog {
  readonly agent: Agent.Info | undefined
  /** D-21: whether the agent would be shown `interlink` in a fresh session there. */
  readonly reachable: boolean
  /** The provider/model pairs the Location can serve, for the model preflight. */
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
  readonly sender: (
    context: Pick<Tool.Context, "sessionID" | "agent" | "messageID">,
  ) => Effect.Effect<AcfOrigin.Identity, Refused>
  /** Persisted facts for a session whose Location may be cold: never loads it. */
  readonly stored: (session: SessionSchema.Info) => Effect.Effect<AcfOrigin.Identity>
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
   * Loads the target's Location (building it when cold, as its own wake would), waits for its plugins and reads it
   * there. Never selects, switches or writes.
   */
  readonly inspect: (session: SessionSchema.Info) => Effect.Effect<Inspection, Refused>
  /** Whether the target's Location is already loaded, without loading it. */
  readonly live: (session: SessionSchema.Info) => Effect.Effect<boolean>
  /** Finishes an admission an earlier execution of the same call left pending. */
  readonly resume: (row: Row) => Effect.Effect<Receipt>
  /** The row an earlier execution of this exact tool call wrote, if any (L-076). */
  readonly byCall: (sender: Pick<SenderRef, "sessionID" | "messageID" | "callID">) => Effect.Effect<Row | undefined>
  readonly row: (id: ID) => Effect.Effect<Row | undefined>
  /**
   * P-3 `catalog(agent, { activate: true })`: loads the target project's Location, waits for its plugins and reads
   * the agent there. Used only for a new session, after the caller's directory gate.
   */
  readonly catalog: (location: Location.Ref, agent: Agent.ID) => Effect.Effect<Catalog, Refused>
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
  /** Every task row closed since `since`, for the measurement report. */
  readonly closedTasks: () => Effect.Effect<readonly Row[]>
  /** The exact text of a task's prompt or return, from a named retained source, or undefined when none remains. */
  readonly text: (id: ID) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/acf/Interlink") {}

const OPEN: InterlinkSql.TaskState = "open"
const live: readonly InterlinkSql.Admitted[] = ["pending", "admitted"]

const make = (settings: Settings) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const inbox = yield* SessionInbox.Service
    const instances = yield* Instance.Service
    const projectService = yield* Project.Service
    const jobs = yield* Job.Service
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const state = { ordering: unordered, ready: false }
    // Until the table exists no reader or projector issues SQL against it (§2.3, §2.10).
    if (settings.enabled) state.ready = yield* InterlinkSql.exists(db)
    const ensure = Effect.gen(function* () {
      if (state.ready) return
      yield* InterlinkSql.ensure(db)
      state.ready = true
    })
    const now = Clock.currentTimeMillis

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
      yield* db
        .update(Table)
        .set({ admitted: "undeliverable", admitted_reason: reason, payload: null })
        .where(and(eq(Table.id, id), inArray(Table.admitted, live)))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(Table)
        .set({ state: "closed", reason: "undeliverable", time_closed: at })
        .where(and(eq(Table.id, id), eq(Table.kind, "task"), eq(Table.state, OPEN)))
        .run()
        .pipe(Effect.orDie)
    })

    /**
     * Admission inside the recipient's inbox gate (§2.5). Only the gate's unlocked primitives run here; the section is
     * a row read, a presence lookup and at most one admission. The caller holds the Stop ordering lock.
     */
    const admitInGate = (recipient: SessionID, id: ID) =>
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
          const before = yield* presence(recipient, id)
          if (before.type !== "absent") {
            yield* settle(id, before)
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
          // The wake rule (§2.5): taken in the admission's own section, never deferred.
          if (
            payload.wake &&
            marker === undefined &&
            after.type === "inbox" &&
            !session.revert &&
            !(yield* state.ordering.stopped(recipient))
          )
            yield* execution.wake(recipient)
          return yield* row(id)
        }),
      )

    const admitUnder = (recipient: SessionID, id: ID) => state.ordering.withLock(admitInGate(recipient, id))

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
      const from = InterlinkIdentity.format(input.sender.identity)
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
            yield* insert({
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
              time_created: at,
            })
            if (input.followup && input.task !== undefined)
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

    /** The recipient's idle markers since a task was admitted: turns that ended before it returned (§2.12). */
    const ends = Effect.fnUntraced(function* (recipient: SessionID, since: number | null) {
      const result = yield* db
        .select({ count: sql<number>`count(*)` })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, recipient),
            eq(SessionMessageTable.type, "idle"),
            sql`${SessionMessageTable.seq} > ${since ?? -1}`,
          ),
        )
        .get()
        .pipe(Effect.orDie)
      return result?.count ?? 0
    })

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
      const closedEnds = yield* ends(task.recipient_session, task.enqueued_seq ?? task.read_seq)
      const model = input.sender.identity.served.state === "known" ? input.sender.identity.served.model.id : undefined
      // The winner is decided here, with the return row, in one transaction.
      const won = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const closed = yield* db
                .update(Table)
                .set({
                  state: "returned",
                  return_id: id,
                  time_closed: at,
                  ends: closedEnds,
                  models: [...(task.models ?? []), ...(model === undefined ? [] : [model])],
                })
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

    const cancel: Interface["cancel"] = Effect.fn("AcfInterlink.cancel")(function* (input) {
      yield* ensure
      const task = yield* row(input.task)
      if (task === undefined || task.kind !== "task")
        return yield* new Refused({ message: InterlinkText.refusal.unknownTask(input.task) })
      if (task.sender_session !== input.sender.sessionID)
        return yield* new Refused({ message: InterlinkText.refusal.notCaller(input.task) })
      const recipient = task.recipient_session
      // Classified and acted on in the recipient's gate, from the row and the current native presence (§2.8).
      const decided = yield* Effect.uninterruptible(
        SessionInbox.serialized(
          recipient,
          Effect.gen(function* () {
            const current = yield* row(input.task)
            if (current === undefined || current.state !== OPEN) return { type: "noop" as const, current }
            const at = yield* now
            if (current.admitted === "pending") {
              const found = yield* presence(recipient, input.task)
              if (found.type !== "absent") yield* settle(input.task, found)
            }
            const fresh = (yield* row(input.task))!
            const close = db
              .update(Table)
              .set({ state: "cancelled", time_closed: at })
              .where(and(eq(Table.id, input.task), eq(Table.state, OPEN)))
              .run()
              .pipe(Effect.orDie)
            const withdraw = db
              .update(Table)
              .set({ admitted: "withdrawn", payload: null })
              .where(and(eq(Table.id, input.task), inArray(Table.admitted, live)))
              .run()
              .pipe(Effect.orDie)
            if (fresh.admitted === "pending") {
              // No inbox entry. A new session's first task still under preparation is decided as a task only: the
              // first-task step settles its input from native presence (§2.4).
              const preparing = fresh.created && fresh.payload?.type === "user"
              yield* db
                .transaction(() => (preparing ? close : close.pipe(Effect.andThen(withdraw))), {
                  behavior: "immediate",
                })
                .pipe(Effect.orDie)
              return { type: "closed" as const }
            }
            if (fresh.admitted === "admitted") {
              const found = yield* presence(recipient, input.task)
              yield* close
              if (found.type === "inbox") {
                // The inbox cancellation body, inside this section, as `SessionInbox.cancel`'s own body does. The
                // projector marks the input withdrawn; the task is already closed, so it keeps this cancel's outcome.
                yield* bus
                  .publish(SessionEvent.InboxCancelled, { sessionID: recipient, inboxID: input.task })
                  .pipe(
                    Effect.catchDefect((defect) =>
                      defect instanceof SessionInbox.LifecycleConflict ? Effect.void : Effect.die(defect),
                    ),
                  )
                yield* withdraw
                return { type: "closed" as const }
              }
              // Removed by an undo whose reconcile has not run: never re-admitted, nothing published.
              yield* withdraw
              return { type: "closed" as const }
            }
            if (fresh.admitted === "read") {
              yield* close
              const id = yield* notice({
                kind: "cancelled",
                recipient,
                task: input.task,
                text: InterlinkText.notice.cancelled(input.task, input.reason),
                passive: false,
              })
              return { type: "notify" as const, id }
            }
            yield* close
            return { type: "closed" as const }
          }),
        ),
      )
      if (decided.type === "notify") yield* Effect.uninterruptible(admitUnder(recipient, decided.id))
      const after = yield* receipt(yield* row(input.task), false)
      return {
        ...after,
        kind: "cancel",
        task: input.task,
        ...(decided.type === "noop" ? { closed: false } : { closed: true }),
      }
    })

    const inspect: Interface["inspect"] = Effect.fn("AcfInterlink.inspect")(function* (session) {
      const projectInfo = (yield* projectService.list({ archived: true })).find((item) => item.id === session.projectID)
      return yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const agent = (yield* (yield* Agent.Service).select(session.agent)).info
        const identity = InterlinkIdentity.read(session, agent, projectInfo)
        if (agent === undefined) return { identity, missing: true, reachable: false }
        const tools = yield* Tool.Service
        const permissions = Permission.merge(agent.permissions, session.permissions ?? [])
        const snapshot = yield* tools.snapshot(permissions)
        return {
          identity,
          missing: false,
          reachable: snapshot.definitions.some((definition) => definition.name === InterlinkText.name),
        }
      }).pipe(
        instances.provide(session),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(session.id) })),
        ),
      )
    })

    const projectOf = (projectID: string) =>
      projectService.list({ archived: true }).pipe(Effect.map((list) => list.find((item) => item.id === projectID)))

    const sender: Interface["sender"] = Effect.fn("AcfInterlink.sender")(function* (context) {
      const session = yield* store.get(context.sessionID)
      if (session === undefined)
        return yield* new Refused({ message: InterlinkText.refusal.unknown(context.sessionID) })
      return yield* InterlinkIdentity.forCall(store, context, session, yield* projectOf(session.projectID)).pipe(
        Effect.mapError((error) => new Refused({ message: InterlinkText.refusal.evidence(error.reason) })),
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

    const catalog: Interface["catalog"] = Effect.fn("AcfInterlink.catalog")(function* (where, agentID) {
      return yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const agent = yield* (yield* Agent.Service).get(agentID)
        const models = yield* (yield* Model.Service).available()
        const available = new Set(models.map((model) => `${model.providerID}/${model.id}`))
        if (agent === undefined) return { agent, reachable: false, available }
        const snapshot = yield* (yield* Tool.Service).snapshot(agent.permissions)
        return {
          agent,
          reachable: snapshot.definitions.some((definition) => definition.name === InterlinkText.name),
          available,
        }
      }).pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical(where))),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(where.directory) })),
        ),
      )
    })

    const preflight: Interface["preflight"] = (directory) =>
      projectService
        .resolve(AbsolutePath.make(directory), { persist: false })
        .pipe(Effect.map((resolved) => resolved.id as string))

    /**
     * §2.4 step 5.4: the first task's settlement from native presence, under the Stop ordering lock and in the new
     * session's gate. A Stop or a cancel during the prompt's preparation decided the task; this settles the input.
     */
    const settleFirst = (sessionID: SessionID, id: ID) =>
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
              )
                yield* execution.wake(sessionID)
              return { row: yield* row(id) }
            }
            const withdraw = db
              .update(Table)
              .set({ admitted: "withdrawn", payload: null })
              .where(and(eq(Table.id, id), inArray(Table.admitted, live)))
              .run()
              .pipe(Effect.orDie)
            if (found.type === "absent") {
              yield* withdraw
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
              // The cancellation body, in this gate, as `SessionInbox.cancel`'s own body does; no notice.
              yield* bus
                .publish(SessionEvent.InboxCancelled, { sessionID, inboxID: id })
                .pipe(
                  Effect.catchDefect((defect) =>
                    defect instanceof SessionInbox.LifecycleConflict ? Effect.void : Effect.die(defect),
                  ),
                )
              yield* withdraw
              return { row: yield* row(id) }
            }
            // Stopped: the input stays readable beside the Stop notice, with no wake.
            yield* settle(id, found)
            return { row: yield* row(id) }
          }),
        ),
      )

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
        payload: { ...payload, type: "user" },
        admitted: "pending",
        state: OPEN,
        followups: 0,
        time_created: at,
      })
      const written = yield* row(id)
      if (written === undefined || written.recipient_session !== sessionID) {
        const earlier = yield* byCall(input.sender)
        if (earlier !== undefined) return yield* resume(earlier)
      }
      // Top-level, under the pre-allocated ID; provenance stays out of session metadata, which children inherit.
      yield* sessions
        .create({
          id: sessionID,
          location: input.location,
          agent: input.agent,
          ...(input.model === undefined ? {} : { model: input.model }),
        })
        .pipe(Effect.orDie)
      // Outside both locks: it takes the gate itself and its preparation awaits activation and prompt hooks.
      // The first task always queues and never wakes here.
      yield* sessions
        .prompt({
          sessionID,
          id,
          text: payload.text,
          metadata: payload.metadata,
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
      const settled = yield* Effect.uninterruptible(settleFirst(sessionID, id))
      if (settled.notify !== undefined) yield* Effect.uninterruptible(admitUnder(sessionID, settled.notify))
      if (settled.row?.admitted === "undeliverable")
        return yield* new Refused({ message: InterlinkText.refusal.firstFailed(sessionID) })
      return yield* receipt(settled.row, false)
    })

    const resume: Interface["resume"] = (current) =>
      Effect.uninterruptible(admitUnder(current.recipient_session, current.id)).pipe(
        Effect.flatMap((after) => receipt(after, true, current.kind === "return" ? true : undefined)),
      )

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

    const closedTasks: Interface["closedTasks"] = () =>
      state.ready
        ? db
            .select()
            .from(Table)
            .where(eq(Table.kind, "task"))
            .orderBy(asc(Table.time_created))
            .all()
            .pipe(Effect.orDie)
        : Effect.succeed([])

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

    return Service.of({
      enabled: settings.enabled,
      settings,
      order: (ordering) =>
        Effect.sync(() => {
          state.ordering = ordering
        }),
      session: (sessionID) => store.get(sessionID),
      sender,
      stored: (session) =>
        projectOf(session.projectID).pipe(Effect.map((info) => InterlinkIdentity.stored(session, info))),
      work,
      native,
      children,
      running: runningSessions,
      roots,
      project: projectOf,
      projects: () => projectService.list(),
      inspect,
      catalog,
      preflight,
      start,
      live: (session) => (instances.live === undefined ? Effect.succeed(true) : instances.live(session)),
      resume,
      byCall,
      row,
      deliver,
      answer,
      cancel,
      view: open,
      finished,
      closedTasks,
      text,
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
    stored: (session) => none(InterlinkIdentity.stored(session, undefined)),
    work: () => none({ running: [], owed: [] }),
    native: () => none(undefined),
    children: () => none([]),
    running: () => none([]),
    roots: () => none([]),
    project: () => none(undefined),
    projects: () => none([]),
    inspect: () => refuse,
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
    closedTasks: () => none([]),
    text: () => none(undefined),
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
