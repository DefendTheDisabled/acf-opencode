export * as InterlinkUserTasks from "./user-tasks.js"

import { and, desc, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { SessionMessage } from "../../../session/message.js"
import type { SessionSchema } from "../../../session/schema.js"
import { SessionMessageTable, SessionTable } from "../../../session/sql.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkGates } from "../gates.js"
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
  }) => Effect.Effect<Sent>
  readonly get: (id: string) => Effect.Effect<Found | undefined>
  readonly own: (sessionID: SessionID, limit: number) => Effect.Effect<Owned>
  readonly close: (id: ID, sessionID: SessionID) => Effect.Effect<Closed>
}

const none: Owned = { total: 0, oldest: undefined, items: [], archived: false }

/** The pointed message, in its session: what the insert and every close require. */
const pointed = sql`EXISTS (SELECT 1 FROM session_message m WHERE m.id = ${Table.sender_message} AND m.session_id = ${Table.sender_session})`

export const make = (base: InterlinkBase.Part, gatePart: InterlinkGates.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const state = base.state
    const now = base.now
    const hooks = base.settings.userTaskHooks

    /**
     * One write and its changed event. Only the commit-to-publish span is protected (review R5): the transaction helper
     * masks BEGIN through COMMIT and leaves its lock waits cancellable, so this adds no uninterruptible region of its own.
     * The body marks the session it changed as its last step; the event is published from the write's exit finalizer,
     * which runs uninterruptibly, so an interrupt arriving during the commit cannot drop it. A failed commit after the
     * mark publishes a needless event, which costs each client one re-read.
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
              Effect.suspend(() =>
                changed.sessionID === undefined
                  ? Effect.void
                  : base.bus
                      .publish(AcfUserTasks.Changed, { sessionID: changed.sessionID }, { global: true })
                      .pipe(Effect.ignore),
              ),
            ),
          )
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
     * transaction's own `ensure` (review S7). `ready` is published only once the transaction has committed, so a
     * rolled-back first insert, whose DDL rolled back too, leaves it false.
     */
    const send: Interface["send"] = (input) =>
      Effect.gen(function* () {
        const at = yield* now
        const id = SessionMessage.ID.create()
        const outcome = yield* write((mark) =>
          Effect.gen(function* () {
            yield* UserTaskSql.ensure(db)
            const turn = yield* gatePart.turnOf(input.ref.sessionID, { userTable: true })
            if (hooks?.counted) yield* hooks.counted({ callID: input.ref.callID, count: turn.count })
            if (turn.count >= input.perTurn) return { type: "per-turn", limit: input.perTurn } as Sent
            const written = yield* db
              .all<{ id: ID }>(
                sql`INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, sender_identity, subject, state, time_created)
                    SELECT ${id}, ${UserTaskSql.SCHEMA_VERSION}, ${input.ref.sessionID}, ${input.ref.messageID}, ${input.ref.callID}, ${JSON.stringify(input.identity)}, ${input.subject}, 'open', ${at}
                    WHERE EXISTS (SELECT 1 FROM session_message m WHERE m.id = ${input.ref.messageID} AND m.session_id = ${input.ref.sessionID})
                    ON CONFLICT DO NOTHING RETURNING id`,
              )
              .pipe(Effect.orDie)
            if (written.length > 0) {
              mark(input.ref.sessionID)
              return { type: "sent", id, repeated: false } as Sent
            }
            // The same call, executed twice concurrently, or the pointed message gone.
            const prior = yield* byCallIn(input.ref)
            return (prior === undefined ? { type: "gone" } : { type: "sent", id: prior.id, repeated: true }) as Sent
          }),
        )
        if (outcome.type === "sent" && !outcome.repeated) {
          if (hooks?.committed) yield* hooks.committed({ callID: input.ref.callID })
          state.userReady = true
        }
        return outcome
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

    return {
      ready: () => state.userReady,
      byCall,
      send,
      get,
      own,
      close,
    } satisfies Interface
  })

export type Part = Effect.Success<ReturnType<typeof make>>

/** The disabled service's User Tasks: nothing exists and nothing is written. */
export const disabled: Interface = {
  ready: () => false,
  byCall: () => Effect.succeed(undefined),
  send: () => Effect.die(new Error("Interlink is disabled")),
  get: () => Effect.succeed(undefined),
  own: () => Effect.succeed(none),
  close: () => Effect.succeed({ type: "not-open", state: "ended" }),
}
