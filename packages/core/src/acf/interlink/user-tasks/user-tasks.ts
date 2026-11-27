export * as InterlinkUserTasks from "./user-tasks.js"

import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import type { Form } from "@opencode/schema/form"
import { SessionMessage } from "../../../session/message.js"
import { SessionNotice } from "../../../session/notice.js"
import type { SessionSchema } from "../../../session/schema.js"
import { SessionMessageTable, SessionTable } from "../../../session/sql.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkGates } from "../gates.js"
import { InterlinkMarker } from "../marker.js"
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

export interface Found {
  readonly row: Row
  readonly source: Source
}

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
   * The user followed this task (C2). Clears the follow on every row of its session, then sets this one's only if it is
   * open with a live, unarchived source: a refused follow leaves no follow in that session.
   */
  readonly follow: (id: string) => Effect.Effect<AcfUserTasks.Follow>
  /** The session's followed, open and live task: the one a terminal reply prepared now binds to (C10). */
  readonly bound: (sessionID: SessionID) => Effect.Effect<{ readonly id: ID; readonly subject: string } | undefined>
  /** Closes the task a reply was bound to, if it is still open and its message exists (C9). */
  readonly answer: (input: {
    readonly sessionID: SessionID
    readonly inboxID: ID
    readonly taskID: string
    readonly at: number
  }) => Effect.Effect<boolean>
  /** Reopens the task a withdrawn reply had answered, while its session and message exist (C9). */
  readonly reopen: (sessionID: SessionID, inboxID: ID) => Effect.Effect<boolean>
}

const none: Owned = { total: 0, oldest: undefined, items: [], archived: false }
/** The list while Interlink is disabled or no User Task has been sent on this service: offer nothing. */
const closedList: AcfUserTasks.List = { enabled: false, tasks: [] }

/** The stored notice's key, which is also the reply's binding (C9, C10): `user-task:<inbox ID>:<task ID>`. */
export const key = (inboxID: string, taskID: string) => `user-task:${inboxID}:${taskID}`

/**
 * The task an admitted input is bound to: its admission notice from Interlink whose key starts with exactly this
 * input's prefix. Not a split on `:`: a client-supplied message ID may contain one, and a task ID never does.
 */
export const boundTo = (metadata: Readonly<Record<string, unknown>> | undefined, inboxID: string) => {
  const prefix = key(inboxID, "")
  const found = SessionNotice.admissions(metadata?.[SessionNotice.ADMISSION_KEY]).valid.find(
    (entry) => entry.stored_notice.producer === InterlinkMarker.PRODUCER && entry.stored_notice.key.startsWith(prefix),
  )
  return found?.stored_notice.key.slice(prefix.length)
}

/** The pointed message, in its session: what the insert and every close require. */
const pointed = sql`EXISTS (SELECT 1 FROM session_message m WHERE m.id = ${Table.sender_message} AND m.session_id = ${Table.sender_session})`
/** Its session exists and is not archived. */
const unarchived = sql`EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${Table.sender_session} AND ${SessionTable.time_archived} IS NULL)`
/** Its session exists, archived or not. */
const sessionExists = sql`EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${SessionTable.id} = ${Table.sender_session})`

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

    /** One primary-key read, with where its source stands. */
    const get: Interface["get"] = (id) =>
      state.userReady
        ? db
            .select({
              row: Table,
              session: SessionTable.id,
              archived: SessionTable.time_archived,
              message: SessionMessageTable.id,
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
              Effect.map((found) =>
                found === undefined
                  ? undefined
                  : {
                      row: found.row,
                      source: (found.session === null || found.message === null
                        ? "gone"
                        : found.archived !== null
                          ? "archived"
                          : "live") as Source,
                    },
              ),
            )
        : Effect.succeed(undefined)

    /**
     * C11: the session's open User Tasks whose message exists, newest first. One aggregate read, which also carries the
     * session's archived flag, then the rows only when there are any. Before the first User Task nothing is read.
     */
    const own: Interface["own"] = (sessionID, limit) =>
      Effect.gen(function* () {
        if (!state.userReady) return none
        const open = and(eq(Table.sender_session, sessionID), eq(Table.state, "open"), pointed)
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
     * nothing to close and reads `ended`.
     */
    const close: Interface["close"] = (id, sessionID) =>
      Effect.gen(function* () {
        const at = yield* now
        const closed = yield* write((mark) =>
          db
            .update(Table)
            .set({ state: "closed", time_closed: at })
            .where(and(eq(Table.id, id), eq(Table.sender_session, sessionID), eq(Table.state, "open"), pointed))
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
        if (found === undefined || found.source === "gone") return { type: "not-open", state: "ended" } as Closed
        return { type: "not-open", state: found.row.state } as Closed
      })

    /**
     * One transaction: every row of the task's session gets the target's follow time or none, by one statement whose
     * eligibility check is inside it, then a by-ID read gives the result. Only rows whose value differs are written, so
     * the changed event follows a real change, and the mark is the body's last step (review S1). An unknown ID matches
     * no session and changes nothing.
     */
    const follow: Interface["follow"] = (id) =>
      Effect.gen(function* () {
        if (!state.userReady) return { followed: false, reason: "gone" }
        const at = yield* now
        return yield* write((mark) =>
          Effect.gen(function* () {
            const target = sql`CASE WHEN ${Table.id} = ${id} AND ${Table.state} = 'open' AND ${unarchived} AND ${pointed} THEN ${at} ELSE NULL END`
            const changed = yield* db
              .all<{ session: SessionID }>(
                sql`UPDATE _acf_user_task SET followed_at = ${target}
                    WHERE sender_session = (SELECT sender_session FROM _acf_user_task WHERE id = ${id})
                      AND followed_at IS NOT ${target}
                    RETURNING sender_session AS session`,
              )
              .pipe(Effect.orDie)
            const found = yield* get(id)
            const result: AcfUserTasks.Follow =
              found === undefined || found.source === "gone"
                ? { followed: false, reason: "gone" }
                : found.row.state !== "open"
                  ? { followed: false, reason: "not-open" }
                  : found.source === "archived"
                    ? { followed: false, reason: "archived" }
                    : { followed: true }
            if (changed.length > 0) mark(changed[0]!.session)
            return result
          }),
        )
      })

    const bound: Interface["bound"] = (sessionID) =>
      state.userReady
        ? db
            .select({ id: Table.id, subject: Table.subject })
            .from(Table)
            .where(
              and(
                eq(Table.sender_session, sessionID),
                eq(Table.state, "open"),
                isNotNull(Table.followed_at),
                unarchived,
                pointed,
              ),
            )
            .limit(1)
            .get()
            .pipe(Effect.orDie)
        : Effect.succeed(undefined)

    /**
     * Closes exactly the task the reply was bound to; nothing selects a task here. `followed_at` stays as it is, so a
     * withdrawn reply's task reopens as the active follow unless a newer follow cleared it (review R2). The message
     * check makes a reply that committed a staged undo removing the task's message close nothing.
     */
    const answer: Interface["answer"] = (input) =>
      write((mark) =>
        db
          .update(Table)
          .set({ state: "answered", answered_by: input.inboxID, time_closed: input.at })
          .where(
            and(
              eq(Table.id, input.taskID as ID),
              eq(Table.sender_session, input.sessionID),
              eq(Table.state, "open"),
              pointed,
            ),
          )
          .returning({ id: Table.id })
          .all()
          .pipe(
            Effect.orDie,
            Effect.tap((rows) => Effect.sync(() => rows.length > 0 && mark(input.sessionID))),
            Effect.map((rows) => rows.length > 0),
          ),
      )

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

    /** Archived still counts: a reopened task in an archived session stays hidden until it is unarchived. */
    const reopen: Interface["reopen"] = (sessionID, inboxID) =>
      write((mark) =>
        db
          .update(Table)
          .set({ state: "open", answered_by: null, time_closed: null })
          .where(
            and(
              eq(Table.answered_by, inboxID),
              eq(Table.sender_session, sessionID),
              eq(Table.state, "answered"),
              sessionExists,
              pointed,
            ),
          )
          .returning({ id: Table.id })
          .all()
          .pipe(
            Effect.orDie,
            Effect.tap((rows) => Effect.sync(() => rows.length > 0 && mark(sessionID))),
            Effect.map((rows) => rows.length > 0),
          ),
      )

    /**
     * C13: open User Tasks across the service whose session exists unarchived and whose message exists, newest first,
     * with each session's title and project. One read; none before the first User Task. A task whose source is archived
     * or gone is left out without any write.
     */
    const list: Interface["list"] = () =>
      state.userReady
        ? db
            .select({ row: Table, title: SessionTable.title, projectID: SessionTable.project_id })
            .from(Table)
            .innerJoin(SessionTable, and(eq(SessionTable.id, Table.sender_session), isNull(SessionTable.time_archived)))
            .where(and(eq(Table.state, "open"), pointed))
            .orderBy(desc(Table.time_created))
            .all()
            .pipe(
              Effect.orDie,
              Effect.map((rows) => ({
                enabled: true,
                tasks: rows.map((found) => ({
                  id: found.row.id,
                  sessionID: found.row.sender_session,
                  projectID: found.projectID,
                  title: found.title ?? undefined,
                  sender: found.row.sender_identity ?? undefined,
                  messageID: found.row.sender_message,
                  callID: found.row.sender_call,
                  subject: found.row.subject,
                  created: found.row.time_created,
                  followed: found.row.followed_at ?? undefined,
                  ...(waits.has(found.row.id) ? { waiting: true as const } : {}),
                })),
              })),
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
      follow,
      bound,
      answer,
      reopen,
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
  follow: () => Effect.succeed({ followed: false, reason: "disabled" }),
  bound: () => Effect.succeed(undefined),
  answer: () => Effect.succeed(false),
  reopen: () => Effect.succeed(false),
}
