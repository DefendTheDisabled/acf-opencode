export * as InterlinkUserTasks from "./user-tasks.js"

import { and, desc, eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import type { Form } from "@opencode/schema/form"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { Session } from "../../../session.js"
import { SessionMessage } from "../../../session/message.js"
import type { SessionSchema } from "../../../session/schema.js"
import { SessionMessageTable, SessionTable } from "../../../session/sql.js"
import { ContextHandoverUnit } from "../../context/handover-unit.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkGates } from "../gates.js"
import { InterlinkOrigin } from "../origin.js"
import { UserTaskSql } from "./tables.js"

// CP-ocp-121 C2: User Tasks, Interlink tasks whose recipient is the user. One row each in their own table; no inbox,
// wake or recipient project. One of the AcfInterlink service's parts; service.ts composes it after the gates, whose
// per-turn count it shares.

type ID = SessionMessage.ID
type SessionID = SessionSchema.ID
export type Row = UserTaskSql.Row
export type State = UserTaskSql.State

const Table = UserTaskSql.UserTaskTable

/** The tool call that sends one: its replay key. */
export interface Ref {
  readonly sessionID: SessionID
  readonly messageID: ID
  readonly callID: string
}

/**
 * Where a task's source stands. `live`: its session exists unarchived and its message exists. `archived`: both exist
 * and the session is archived, which hides it. `gone`: either is missing, which ends it.
 */
export type Source = "live" | "archived" | "gone"

/**
 * CP-ocp-123 4.6: a task as it reads now. `ended`: its source is gone. `answered`: stored so (a v0.8 reply, or a form's
 * answer), or answered by a message that carries its link. A stored `open` row without either is `open`.
 */
export type Status = "open" | "answered" | "closed" | "ended"

export interface Found {
  readonly row: Row
  readonly source: Source
  readonly status: Status
  /** Its sending call is waiting for the answer on a form (4.3). */
  readonly waiting: boolean
}

/** The errors of native prompt admission, which an answer is (4.4 step 3). */
export type PromptErrors = Effect.Error<ReturnType<Session.Interface["prompt"]>>

export type Sent =
  | { readonly type: "sent"; readonly id: ID; readonly repeated: boolean }
  | { readonly type: "per-turn"; readonly limit: number }
  /** The message the task would point at no longer exists. */
  | { readonly type: "gone" }

export type Closed =
  | { readonly type: "closed" }
  /** Not open: `answered`, `closed`, or `ended` when its message or session is gone. */
  | { readonly type: "not-open"; readonly state: State | "ended" }

/** A session's open User Tasks whose message exists (C11): the newest few, how many in all, and the oldest's age. */
export interface Owned {
  readonly total: number
  readonly oldest: number | undefined
  readonly items: readonly Row[]
  /** The session is archived, which hides its tasks from the user's lists. */
  readonly archived: boolean
}

export interface Interface {
  /** Whether the table exists: false until the first User Task commits. Readers outside a send rely on it. */
  readonly ready: () => boolean
  readonly byCall: (ref: Ref) => Effect.Effect<Row | undefined>
  readonly send: (input: {
    readonly ref: Ref
    readonly identity: AcfAgentIdentity.Info
    readonly subject: string
    readonly perTurn: number
    /** CP-ocp-123 4.2: the task's ID, created by a waiting send before its row exists; otherwise created here. */
    readonly id?: ID
  }) => Effect.Effect<Sent>
  /**
   * CP-ocp-123 4.3: the tasks whose sending call is waiting for the user's answer on a form. In memory, as Forms are,
   * so it ends with the process. An ID is reserved before its row exists and held through its settlement (4.2).
   */
  readonly waiting: {
    readonly begin: (id: ID, sessionID: SessionID) => Effect.Effect<void>
    /** Releases the reservation; with `publish`, the changed event follows, so every client re-reads. */
    readonly end: (id: ID, options: { readonly publish: boolean }) => Effect.Effect<void>
    readonly has: (id: string) => boolean
  }
  /**
   * CP-ocp-123 4.2: a waiting task answered on its form. One conditional write, `answered` by the form's ID, while the
   * row is open and its message exists; true when it changed the row.
   */
  readonly settle: (id: ID, formID: Form.ID) => Effect.Effect<boolean>
  readonly get: (id: string) => Effect.Effect<Found | undefined>
  readonly own: (sessionID: SessionID, limit: number) => Effect.Effect<Owned>
  /** C13: the user's list across the service. */
  readonly list: () => Effect.Effect<AcfUserTasks.List>
  readonly close: (id: ID, sessionID: SessionID) => Effect.Effect<Closed>
  /**
   * CP-ocp-123 4.4: the user's answer to one async task, admitted as the user's message in the task's session under
   * the submission's own ID, with the task's link in its stamped origin. A retry of the same submission is accepted
   * with nothing admitted; any refusal admits and wakes nothing.
   */
  readonly answer: (input: {
    readonly id: string
    /** The submission's own message ID, chosen by the client. */
    readonly messageID?: SessionMessage.ID
    readonly prompt: PromptInput.Prompt
    /** The server's stamp: the classified origin, completed here with `answers`. */
    readonly metadata?: Record<string, unknown>
    readonly delivery?: SessionInbox.Delivery
  }) => Effect.Effect<AcfUserTasks.Answered, PromptErrors>
  /**
   * CP-ocp-123 4.6, 4.9: a change in the session that can reopen a task with nothing written (a withdrawn or undone
   * answer). Publishes the changed event when the session sent any User Task, so lists refresh.
   */
  readonly touched: (sessionID: SessionID) => Effect.Effect<void>
  /** CP-ocp-123 4.4 step 4: the changed event for a committed answer, published by the service's subscriber. */
  readonly announce: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * CP-ocp-125 (audit M1): a committed delivery. When the delivered message is a linked answer, the changed event
   * follows, since History then reads that task answered at the delivery rather than queued at the admission.
   */
  readonly delivered: (sessionID: SessionID, messageID: ID) => Effect.Effect<void>
}

const none: Owned = { total: 0, oldest: undefined, items: [], archived: false }
/** The list while Interlink is disabled or no User Task has been sent on this service: offer nothing. */
const closedList: AcfUserTasks.List = { enabled: false, tasks: [], recent: [] }

/** The pointed message, in its session: what the insert and every close require. */
const pointed = sql`EXISTS (SELECT 1 FROM session_message m WHERE m.id = ${Table.sender_message} AND m.session_id = ${Table.sender_session})`

/**
 * CP-ocp-123 4.6: answered by a message, read and not written. A `user` message in the task's session after its call,
 * or a queued `user` item, whose stamped origin links this task. Only the answer route admits an item with the link
 * (the server strips any a client supplies), and only for a task that exists, so the queued arm needs no `seq` bound.
 * The link is in no index: an open task reads its session's later `user` rows until one matches (re-check S5).
 */
const answeredByMessage = sql`(EXISTS (SELECT 1 FROM session_message am
    WHERE am.session_id = ${Table.sender_session} AND am.type = 'user'
      AND am.seq > (SELECT ac.seq FROM session_message ac WHERE ac.id = ${Table.sender_message})
      AND json_extract(am.data, '$.metadata.acf.origin.answers.task') = ${Table.id})
  OR EXISTS (SELECT 1 FROM session_inbox ai
    WHERE ai.session_id = ${Table.sender_session} AND ai.type = 'user'
      AND json_extract(ai.payload, '$.metadata.acf.origin.answers.task') = ${Table.id}))`
/** Open as it reads now: stored open, its message present, and answered by no message. */
const openNow = and(eq(Table.state, "open"), pointed, sql`NOT ${answeredByMessage}`)

/**
 * CP-ocp-125 4.2: the most stored-ended rows one list read takes, newest closed first. The read has no early stop: a
 * task closed before these and answered later is not read (2.5).
 */
export const HISTORY_POOL = 500

/** CP-ocp-125 4.2: one candidate row of the list's read, with what its classification needs. */
interface Candidate {
  readonly id: ID
  readonly sender_session: SessionID
  readonly sender_message: ID
  readonly sender_call: string
  readonly sender_identity: string | null
  readonly subject: string
  readonly state: State
  readonly answered_by: string | null
  readonly time_created: number
  readonly time_closed: number | null
  /** Its session's ID, when the session exists. */
  readonly session: string | null
  readonly archived: number | null
  readonly title: string | null
  readonly project: string | null
  /** Its call's message, when that exists in its session. */
  readonly call: string | null
  /** The first linked `user` row after the call, by seq: its time. */
  readonly delivered: number | null
  /** The earliest queued linked `user` item: its admission time. */
  readonly queued: number | null
}

/**
 * CP-ocp-125 4.2: the list's projection over one candidate set, newest created first. Each row's session and call
 * message are joined by key. A row whose session is live and whose call exists, and that is not stored answered, also
 * reads its linked answer: the first linked `user` row after the call by seq, through `(session_id, type, seq)`, which
 * is CP-123's answered test asking for the row rather than its existence; and the earliest queued linked item.
 */
const projection = (from: string) => `SELECT t.id AS id, t.sender_session AS sender_session,
    t.sender_message AS sender_message, t.sender_call AS sender_call, t.sender_identity AS sender_identity,
    t.subject AS subject, t.state AS state, t.answered_by AS answered_by, t.time_created AS time_created,
    t.time_closed AS time_closed, s.id AS session, s.time_archived AS archived, s.title AS title,
    s.project_id AS project, c.id AS call,
    CASE WHEN s.id IS NOT NULL AND s.time_archived IS NULL AND c.id IS NOT NULL AND t.state <> 'answered' THEN
      (SELECT am.time_created FROM session_message am
        WHERE am.session_id = t.sender_session AND am.type = 'user' AND am.seq > c.seq
          AND json_extract(am.data, '$.metadata.acf.origin.answers.task') = t.id
        ORDER BY am.seq LIMIT 1) END AS delivered,
    CASE WHEN s.id IS NOT NULL AND s.time_archived IS NULL AND c.id IS NOT NULL AND t.state <> 'answered' THEN
      (SELECT min(ai.time_created) FROM session_inbox ai
        WHERE ai.session_id = t.sender_session AND ai.type = 'user'
          AND json_extract(ai.payload, '$.metadata.acf.origin.answers.task') = t.id) END AS queued
  FROM (${from}) t
  LEFT JOIN session_v2 s ON s.id = t.sender_session
  LEFT JOIN session_message c ON c.id = t.sender_message AND c.session_id = t.sender_session
  ORDER BY t.time_created DESC, t.id DESC`

/**
 * CP-ocp-125 4.2: the list's two statements, run in one deferred read transaction; exported so their plans can be
 * checked. `open`: every stored-open row, through `_acf_user_task_open_idx`, as the open list has read them. `ended`:
 * at most `HISTORY_POOL` stored answered or closed rows, newest closed first, through `_acf_user_task_closed_idx`.
 */
export const HistorySql = {
  open: projection(`SELECT * FROM _acf_user_task WHERE state = 'open'`),
  ended: projection(
    `SELECT * FROM _acf_user_task WHERE time_closed IS NOT NULL AND state IN ('answered', 'closed') ORDER BY time_closed DESC, id DESC LIMIT ${HISTORY_POOL}`,
  ),
} as const

/** The stored identity, read as drizzle's JSON column reads it. */
const identity = (value: string | null) =>
  value === null ? undefined : ((JSON.parse(value) as AcfAgentIdentity.Info | null) ?? undefined)

/**
 * CP-ocp-125 4.2: one candidate, classified in CP-123 `get`'s precedence: out when its session is gone or archived;
 * gone when its call is; stored answered (on the form when `answered_by` is a form's ID, else a v0.8 reply); a linked
 * answer, delivered or only queued; stored closed; otherwise open.
 */
const classify = (
  row: Candidate,
):
  | { readonly type: "open"; readonly task: AcfUserTasks.Task }
  | { readonly type: "ended"; readonly ended: AcfUserTasks.Ended }
  | undefined => {
  if (row.session === null || row.archived !== null || row.project === null) return undefined
  const sender = identity(row.sender_identity) ?? undefined
  // The open list's item shape, as CP-123 builds it.
  const task: AcfUserTasks.Task = {
    id: row.id,
    sessionID: row.sender_session,
    projectID: row.project as AcfUserTasks.Task["projectID"],
    title: row.title ?? undefined,
    sender,
    messageID: row.sender_message,
    callID: row.sender_call,
    subject: row.subject,
    created: row.time_created,
  }
  const ended = (value: Omit<AcfUserTasks.Ended, "task">) => ({ type: "ended" as const, ended: { task, ...value } })
  if (row.call === null) return ended({ ended: "gone" })
  if (row.state === "answered")
    return ended({
      ended: "answered",
      by: row.answered_by?.startsWith("frm_") ? "form" : "message",
      ...(row.time_closed === null ? {} : { at: row.time_closed }),
    })
  if (row.delivered !== null) return ended({ ended: "answered", by: "message", at: row.delivered })
  if (row.queued !== null) return ended({ ended: "answered", by: "message", queued: true, at: row.queued })
  if (row.state === "closed")
    return ended({ ended: "cancelled", ...(row.time_closed === null ? {} : { at: row.time_closed }) })
  return { type: "open", task }
}

/**
 * CP-ocp-125 4.2: History, ranked after every candidate is classified: the newest timed ends by when each ended, then
 * gone tasks, which have no time, newest created first, `recentLimit` in all.
 */
const recent = (ended: readonly AcfUserTasks.Ended[]) => {
  const newer = (a: number, b: number, ida: string, idb: string) => b - a || (idb > ida ? 1 : idb < ida ? -1 : 0)
  const timed = ended
    .filter((item) => item.at !== undefined)
    .toSorted((a, b) => newer(a.at!, b.at!, a.task.id, b.task.id))
  const gone = ended
    .filter((item) => item.at === undefined)
    .toSorted((a, b) => newer(a.task.created, b.task.created, a.task.id, b.task.id))
  return [...timed, ...gone].slice(0, AcfUserTasks.recentLimit)
}

export const make = (base: InterlinkBase.Part, gatePart: InterlinkGates.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const state = base.state
    const now = base.now
    const hooks = base.settings.userTaskHooks

    /** The changed event, home-wide: the client handles it for every session at once. */
    const publish = (sessionID: SessionID) =>
      base.bus.publish(AcfUserTasks.Changed, { sessionID }, { global: true }).pipe(Effect.ignore)

    /**
     * One write and its changed event; this adds no uninterruptible region of its own (review R5). The transaction helper
     * masks reserving the connection, BEGIN, COMMIT and ROLLBACK, and runs the body, and its pauses between attempts on
     * another connection's lock, at the caller's interruptibility (`database/drizzle/effect-sqlite/session.ts:148-212`).
     * An interrupt in the body or in such a pause writes nothing. One that arrives while this process's only connection
     * is held by another transaction takes effect once that releases it, still before anything is written; one that
     * arrives during COMMIT is deferred past it (review S1). The body marks the session it changed as its last step, and
     * the write's exit finalizer, which runs uninterruptibly, publishes the event, so an interrupt deferred past the
     * commit cannot drop it. A commit that fails after the mark publishes a needless event: each client re-reads once.
     */
    const write = <A>(body: (mark: (sessionID: SessionID) => void) => Effect.Effect<A>) =>
      Effect.suspend(() => {
        const changed: { sessionID?: SessionID } = {}
        return base
          .atomically(
            body((sessionID) => {
              changed.sessionID = sessionID
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.suspend(() => (changed.sessionID === undefined ? Effect.void : publish(changed.sessionID))),
            ),
          )
      })

    /** Whether the task's row committed. A failed read counts as not committed. */
    const stored = (id: ID) =>
      db
        .select({ id: Table.id })
        .from(Table)
        .where(eq(Table.id, id))
        .get()
        .pipe(
          Effect.exit,
          Effect.map((read) => Exit.isSuccess(read) && read.value !== undefined),
        )

    /**
     * The send's handoff after an insert (review A1). Once the transaction has committed, the table is ready and then
     * the event is published, so a reader the event wakes finds the task listed. It runs as the send's exit finalizer,
     * uninterruptibly, so a Stop of the sender arriving now cannot skip it. An interrupt deferred past COMMIT makes the
     * exit a failure though the task committed, so a failed exit is settled by reading the task's row; a successful one
     * needs no read.
     */
    const committed = (exit: Exit.Exit<unknown, unknown>, id: ID, ref: Ref) =>
      Effect.gen(function* () {
        if (!Exit.isSuccess(exit) && !(yield* stored(id))) return
        if (hooks?.committed) yield* hooks.committed({ callID: ref.callID })
        state.userReady = true
        yield* publish(ref.sessionID)
      })

    const byCall = (ref: Ref) =>
      state.userReady
        ? db
            .select()
            .from(Table)
            .where(
              and(
                eq(Table.sender_session, ref.sessionID),
                eq(Table.sender_message, ref.messageID),
                eq(Table.sender_call, ref.callID),
              ),
            )
            .get()
            .pipe(Effect.orDie)
        : Effect.succeed(undefined)

    /**
     * One transaction: the table, the per-turn count and the insert (C2, C7). The check and the insert share it on the
     * single writer, so the cap is strict among User Task inserts. The count is taken whatever `ready` says, after this
     * transaction's own `ensure` (review S7). It commits only when it inserted (review A1): a send that inserts nothing
     * ends the transaction with its outcome as a failure, so it rolls back, and a refused first send leaves no table.
     * The table therefore exists only once a User Task has been sent. Before refusing, the call's own row answers with
     * its receipt, so a repeat of a committed call is never refused at the cap (review S2).
     */
    const send: Interface["send"] = (input) =>
      Effect.gen(function* () {
        const at = yield* now
        const id = input.id ?? SessionMessage.ID.create()
        const inserted = { done: false }
        const kept = (refusal: Sent) =>
          byCallIn(input.ref).pipe(
            Effect.flatMap((prior) =>
              Effect.fail({
                kept: prior === undefined ? refusal : ({ type: "sent", id: prior.id, repeated: true } as Sent),
              }),
            ),
          )
        return yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                yield* UserTaskSql.ensure(db)
                const turn = yield* gatePart.turnOf(input.ref.sessionID, { userTable: true })
                if (hooks?.counted) yield* hooks.counted({ callID: input.ref.callID, count: turn.count })
                if (turn.count >= input.perTurn) return yield* kept({ type: "per-turn", limit: input.perTurn })
                const written = yield* db
                  .all<{ id: ID }>(
                    sql`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, sender_identity, subject, state, time_created)
                        SELECT ${id}, ${UserTaskSql.SCHEMA_VERSION}, ${input.ref.sessionID}, ${input.ref.messageID}, ${input.ref.callID}, ${JSON.stringify(input.identity)}, ${input.subject}, 'open', ${at}
                        WHERE EXISTS (SELECT 1 FROM session_message m WHERE m.id = ${input.ref.messageID} AND m.session_id = ${input.ref.sessionID})
                        ON CONFLICT DO NOTHING RETURNING id`,
                  )
                  .pipe(Effect.orDie)
                // Nothing inserted: the same call, executed twice concurrently, or the pointed message gone.
                if (written.length === 0) return yield* kept({ type: "gone" })
                inserted.done = true
                return { type: "sent", id, repeated: false } as Sent
              }),
            { behavior: "immediate" },
          )
          .pipe(
            Effect.onExit((exit) => (inserted.done ? committed(exit, id, input.ref) : Effect.void)),
            Effect.catchTag("SqlError", Effect.die),
            Effect.catch((failed) => Effect.succeed(failed.kept)),
          )
      })

    /** The replay read inside the send's own transaction, where the table certainly exists. */
    const byCallIn = (ref: Ref) =>
      db
        .select()
        .from(Table)
        .where(
          and(
            eq(Table.sender_session, ref.sessionID),
            eq(Table.sender_message, ref.messageID),
            eq(Table.sender_call, ref.callID),
          ),
        )
        .get()
        .pipe(Effect.orDie)

    /** One primary-key read, with where its source stands and how it reads now (CP-ocp-123 4.6). */
    const get: Interface["get"] = (id) =>
      state.userReady
        ? db
            .select({
              row: Table,
              session: SessionTable.id,
              archived: SessionTable.time_archived,
              message: SessionMessageTable.id,
              byMessage: sql<number>`${answeredByMessage}`,
            })
            .from(Table)
            .leftJoin(SessionTable, eq(SessionTable.id, Table.sender_session))
            .leftJoin(
              SessionMessageTable,
              and(
                eq(SessionMessageTable.id, Table.sender_message),
                eq(SessionMessageTable.session_id, Table.sender_session),
              ),
            )
            .where(eq(Table.id, id as ID))
            .get()
            .pipe(
              Effect.orDie,
              Effect.map((found) => {
                if (found === undefined) return undefined
                const source: Source =
                  found.session === null || found.message === null
                    ? "gone"
                    : found.archived !== null
                      ? "archived"
                      : "live"
                const status: Status =
                  source === "gone"
                    ? "ended"
                    : found.row.state === "answered" || Boolean(found.byMessage)
                      ? "answered"
                      : found.row.state
                return { row: found.row, source, status, waiting: waits.has(found.row.id) }
              }),
            )
        : Effect.succeed(undefined)

    /**
     * C11: the session's open User Tasks whose message exists, newest first. One aggregate read, which also carries the
     * session's archived flag, then the rows only when there are any. Before the first User Task nothing is read.
     */
    const own: Interface["own"] = (sessionID, limit) =>
      Effect.gen(function* () {
        if (!state.userReady) return none
        const open = and(eq(Table.sender_session, sessionID), openNow)
        const totals = yield* db
          .select({
            total: sql<number>`count(*)`,
            oldest: sql<number | null>`min(${Table.time_created})`,
            archived: sql<
              number | null
            >`(SELECT ${SessionTable.time_archived} FROM ${SessionTable} WHERE ${SessionTable.id} = ${sessionID})`,
          })
          .from(Table)
          .where(open)
          .get()
          .pipe(Effect.orDie)
        if (totals === undefined || totals.total === 0) return none
        const items = yield* db
          .select()
          .from(Table)
          .where(open)
          .orderBy(desc(Table.time_created))
          .limit(limit)
          .all()
          .pipe(Effect.orDie)
        return { total: totals.total, oldest: totals.oldest ?? undefined, items, archived: totals.archived !== null }
      })

    /**
     * The agent's close. An archived task can be closed: the agent may close what the user cannot see. A gone one has
     * nothing to close and reads `ended`; one a message answers reads `answered` (CP-ocp-123 4.10).
     */
    const close: Interface["close"] = (id, sessionID) =>
      Effect.gen(function* () {
        const at = yield* now
        const closed = yield* write((mark) =>
          db
            .update(Table)
            .set({ state: "closed", time_closed: at })
            .where(and(eq(Table.id, id), eq(Table.sender_session, sessionID), openNow))
            .returning({ id: Table.id })
            .all()
            .pipe(
              Effect.orDie,
              Effect.tap((rows) => Effect.sync(() => rows.length > 0 && mark(sessionID))),
              Effect.map((rows) => rows.length > 0),
            ),
        )
        if (closed) return { type: "closed" } as Closed
        const found = yield* get(id)
        if (found === undefined || found.status === "ended") return { type: "not-open", state: "ended" } as Closed
        return { type: "not-open", state: found.status } as Closed
      })

    /** CP-ocp-123 4.3: each waiting task, with the session that sent it, for the release's changed event. */
    const waits = new Map<ID, SessionID>()
    const waiting: Interface["waiting"] = {
      begin: (id, sessionID) =>
        Effect.sync(() => {
          waits.set(id, sessionID)
        }),
      end: (id, options) =>
        Effect.suspend(() => {
          const sessionID = waits.get(id)
          waits.delete(id)
          return options.publish && sessionID !== undefined ? publish(sessionID) : Effect.void
        }),
      has: (id) => waits.has(id as ID),
    }

    /** CP-ocp-123 4.2: the form's answer, recorded while the call still waits; the write publishes when it changed. */
    const settle: Interface["settle"] = (id, formID) =>
      Effect.gen(function* () {
        if (hooks?.settling) yield* hooks.settling({ id })
        const at = yield* now
        return yield* write((mark) =>
          db
            .update(Table)
            .set({ state: "answered", answered_by: formID, time_closed: at })
            .where(and(eq(Table.id, id), eq(Table.state, "open"), pointed))
            .returning({ session: Table.sender_session })
            .all()
            .pipe(
              Effect.orDie,
              Effect.tap((rows) => Effect.sync(() => rows.length > 0 && mark(rows[0]!.session))),
              Effect.map((rows) => rows.length > 0),
            ),
        )
      })

    /** CP-ocp-123 4.4 step 1: who holds the submission's ID, read in one statement across transcript and inbox. */
    const holder = (task: string, message: SessionMessage.ID) =>
      db
        .all<{ type: string; own: number; linked: number | null }>(
          sql`SELECT m.type AS type, m.session_id = t.sender_session AS own,
                     json_extract(m.data, '$.metadata.acf.origin.answers.task') = t.id AS linked
                FROM session_message m, _acf_user_task t WHERE m.id = ${message} AND t.id = ${task}
              UNION ALL
              SELECT i.type, i.session_id = t.sender_session,
                     json_extract(i.payload, '$.metadata.acf.origin.answers.task') = t.id
                FROM session_inbox i, _acf_user_task t WHERE i.id = ${message} AND t.id = ${task}`,
        )
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows[0]),
        )

    /**
     * CP-ocp-123 4.4 step 2: whether the session's staged undo, committed by this admission as by any prompt, would
     * remove the task's call. Its boundary is normalized as the commit normalizes it (read only).
     */
    const undone = (row: Row) =>
      Effect.gen(function* () {
        const session = yield* base.store.get(row.sender_session)
        const revert = session?.revert
        if (revert === undefined) return false
        const boundary = yield* ContextHandoverUnit.normalize(db, row.sender_session, revert.messageID)
        if (boundary === undefined) return false
        const call = yield* db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, row.sender_message))
          .get()
          .pipe(Effect.orDie)
        return call !== undefined && call.seq >= boundary.seq
      })

    /**
     * CP-ocp-123 4.4: native admission does the rest, with its own wake; the changed event comes from the subscriber on
     * the committed item (4.9), not from this fiber. A change to the session while the answer prepares is a named
     * tradeoff (2.5), not guarded here.
     */
    const answer: Interface["answer"] = (input) =>
      Effect.gen(function* () {
        const refused = (reason: NonNullable<AcfUserTasks.Answered["reason"]>): AcfUserTasks.Answered => ({
          answered: false,
          reason,
        })
        if (!state.userReady) return refused("gone")
        // 1. A retry is this task's own answer in its own session, queued or delivered; anything else is a conflict.
        if (input.messageID !== undefined) {
          if (hooks?.answering) yield* hooks.answering({ messageID: input.messageID })
          const held = yield* holder(input.id, input.messageID)
          if (held !== undefined)
            return held.type === "user" && Boolean(held.own) && Boolean(held.linked)
              ? { answered: true }
              : refused("conflict")
        }
        // 2. Preflight: refusals write nothing.
        const found = yield* get(input.id)
        if (found === undefined || found.status === "ended") return refused("gone")
        if (found.source === "archived") return refused("archived")
        if (found.status === "closed") return refused("closed")
        if (found.waiting) return refused("waiting")
        if (found.status === "answered") return refused("answered")
        // The runner renders a `user` row from its skills' text, its text and its files; `agents` reach only metadata.
        if (input.prompt.text.trim() === "" && !input.prompt.files?.length && !input.prompt.skills?.length)
          return refused("empty")
        if (yield* undone(found.row)) return refused("undone")
        // 3. The user's message, under the submission's own ID, with the link the tag and the status read.
        const at = yield* now
        const origin = AcfOrigin.read(input.metadata) ?? { kind: "unknown", channel: AcfOrigin.channels.api, at }
        const metadata = InterlinkOrigin.stamp(input.metadata, {
          ...origin,
          answers: { task: found.row.id, subject: found.row.subject },
        })
        const admitted = yield* base.sessions.prompt({
          sessionID: found.row.sender_session,
          ...(input.messageID === undefined ? {} : { id: input.messageID }),
          ...input.prompt,
          metadata,
          ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        })
        // Native reconciliation returned another item that took the ID first (v0.7 re-check S9).
        if (admitted.type !== "user" || AcfOrigin.read(admitted.payload.metadata)?.answers?.task !== found.row.id)
          return refused("conflict")
        return { answered: true }
      })

    const touched: Interface["touched"] = (sessionID) =>
      Effect.gen(function* () {
        if (!state.userReady) return
        const any = yield* db
          .select({ id: Table.id })
          .from(Table)
          .where(eq(Table.sender_session, sessionID))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (any !== undefined) yield* publish(sessionID)
      })

    /**
     * CP-ocp-125 (audit M1): one read of the delivered message by its key, for its stored link. Delivery keeps the
     * inbox item's ID as its message's, and only a linked answer changes what History shows, so any other delivery
     * publishes nothing. Not filtered by the listed tasks: a delivery can move an answer into History.
     */
    const delivered: Interface["delivered"] = (sessionID, messageID) =>
      Effect.gen(function* () {
        if (!state.userReady) return
        const [found] = yield* db
          .all<{ task: string | null }>(
            sql`SELECT json_extract(data, '$.metadata.acf.origin.answers.task') AS task FROM session_message
                  WHERE id = ${messageID} AND session_id = ${sessionID} AND type = 'user'`,
          )
          .pipe(Effect.orDie)
        if (typeof found?.task === "string") yield* publish(sessionID)
      })

    /**
     * C13: open User Tasks across the service whose session exists unarchived and whose message exists, newest first,
     * with each session's title and project; CP-ocp-125 4.2: with History, the recently ended ones, from the same
     * read. One deferred read transaction over two candidate sets, so both sections see one snapshot and a task is in
     * at most one; none before the first User Task. A task whose source is archived or gone is left out of the open
     * list without any write.
     */
    const list: Interface["list"] = () =>
      state.userReady
        ? db
            .transaction(
              () =>
                Effect.all([db.all<Candidate>(sql.raw(HistorySql.open)), db.all<Candidate>(sql.raw(HistorySql.ended))]),
              { behavior: "deferred" },
            )
            .pipe(
              Effect.orDie,
              Effect.map(([open, pool]) => {
                const tasks: AcfUserTasks.Task[] = []
                const ended: AcfUserTasks.Ended[] = []
                for (const row of [...open, ...pool]) {
                  const found = classify(row)
                  if (found === undefined) continue
                  if (found.type === "open")
                    tasks.push(waits.has(row.id) ? { ...found.task, waiting: true as const } : found.task)
                  else ended.push(found.ended)
                }
                return { enabled: true, tasks, recent: recent(ended) }
              }),
            )
        : Effect.succeed(closedList)

    return {
      ready: () => state.userReady,
      byCall,
      send,
      waiting,
      settle,
      get,
      own,
      list,
      close,
      answer,
      touched,
      announce: publish,
      delivered,
    } satisfies Interface
  })

export type Part = Effect.Success<ReturnType<typeof make>>

/** The disabled service's User Tasks: nothing exists and nothing is written. */
export const disabled: Interface = {
  ready: () => false,
  byCall: () => Effect.succeed(undefined),
  send: () => Effect.die(new Error("Interlink is disabled")),
  // CP-ocp-123 4.3: nothing is ever waiting.
  waiting: { begin: () => Effect.void, end: () => Effect.void, has: () => false },
  settle: () => Effect.succeed(false),
  get: () => Effect.succeed(undefined),
  own: () => Effect.succeed(none),
  list: () => Effect.succeed(closedList),
  close: () => Effect.succeed({ type: "not-open", state: "ended" }),
  answer: () => Effect.succeed({ answered: false, reason: "disabled" }),
  touched: () => Effect.void,
  announce: () => Effect.void,
  delivered: () => Effect.void,
}
