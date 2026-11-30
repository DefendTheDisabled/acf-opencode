export * as InterlinkRows from "./rows.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Cause, Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { SessionEvent } from "../../session/event.js"
import { SessionInbox } from "../../session/inbox.js"
import { SessionMessage } from "../../session/message.js"
import { SessionNotice } from "../../session/notice.js"
import type { SessionSchema } from "../../session/schema.js"
import { SessionInboxTable, SessionMessageTable } from "../../session/sql.js"
import { InterlinkIdentity } from "./identity.js"
import { InterlinkSql } from "./tables.js"
import { InterlinkText } from "./text.js"
import {
  Table,
  OPEN,
  live,
  type ID,
  type SessionID,
  type Row,
  type SenderRef,
  type Receipt,
  type Interface,
  type Notified,
} from "./contract.js"
import type { InterlinkBase } from "./base.js"
import { InterlinkPeerInputs } from "./peer/inputs.js"
import { InterlinkPeerScope } from "./peer/scope.js"

// ACF: CP-ocp-113 (K 2.8.3). The marker's `SET` terms: a peer row (with `peer_service`) owing nothing yet is marked as
// owing its close report; native debt (`cancel`, `withdrawal`) is never overwritten. Used only from `stored`, when
// the peer columns exist.
const REPORT = JSON.stringify({ type: "report" } satisfies InterlinkSql.Owed)
const reportMarker = sql.raw(`CASE WHEN peer_service IS NOT NULL AND owed IS NULL THEN '${REPORT}' ELSE owed END`)
const messageReportMarker = sql.raw(
  `CASE WHEN peer_service IS NOT NULL AND kind = 'message' AND owed IS NULL THEN '${REPORT}' ELSE owed END`,
)

// Rows and admission: row reads, native presence and monotone settling, admission into a recipient's inbox
// gate, notices, and the §2.12 measurement every close records. One of the AcfInterlink service's parts
// (CP-ocp-103); service.ts composes them.

export const make = (base: InterlinkBase.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const bus = base.bus
    const store = base.store
    const execution = base.execution
    const inbox = base.inbox
    const state = base.state
    const now = base.now
    const atomically = base.atomically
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
          // ACF: CP-ocp-113 (K 2.8.3): from `stored`, a peer message's report is marked owed; a task's by `closeTasks`.
          const marked = InterlinkPeerScope.stored(base.peer.readiness)
          yield* db
            .update(Table)
            .set({
              admitted: "undeliverable",
              admitted_reason: reason,
              payload: null,
              ...(marked ? { owed: messageReportMarker } : {}),
            })
            .where(and(eq(Table.id, id), inArray(Table.admitted, live)))
            .run()
            .pipe(Effect.orDie)
          if (marked) yield* InterlinkPeerScope.mark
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
    /**
     * The wake rule's action (§2.5): boot collects the session and wakes it after native recovery (§2.14); a live
     * admission wakes it now, adding it to `started` when it had no running execution, so the send's receipt can say
     * the send started it.
     */
    /**
     * CP-ocp-111 §2.3, the wake rule for a recipient with a parent: woken only inside a live run, its Job running and
     * its execution active and not stopping. A wake then rings an execution that exists, which its run awaits; it never
     * starts one with no caller. Memory reads only. A top-level recipient is not restricted.
     */
    const wakeable = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      if (session.parentID === undefined) return true
      const job = yield* base.jobs.get(session.id)
      if (job?.type !== "subagent" || job.status !== "running") return false
      if (!(yield* execution.isActive(session.id))) return false
      return !(yield* execution.isStopping(session.id))
    })

    const wakeOrCollect = (recipient: SessionID, collect?: Set<SessionID>, started?: Set<SessionID>) =>
      Effect.gen(function* () {
        if (collect !== undefined) {
          collect.add(recipient)
          return
        }
        if (started !== undefined && !(yield* execution.isActive(recipient))) started.add(recipient)
        yield* execution.wake(recipient)
      })

    const admitInGate = (recipient: SessionID, id: ID, collect?: Set<SessionID>, started?: Set<SessionID>) =>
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
          // ACF: CP-ocp-113 (C23, K 2.8.5): a peer input's admission guard, here in the gate, in native's order. Below
          // `classified` it waits. Its own entry already stored means the admission began, and native's path below
          // finishes it (no second enqueue, native's wake rule); another entry under its ID is native's conflict; with
          // none, the guard decides.
          if (InterlinkPeerScope.peerInput(current)) {
            if (!InterlinkPeerScope.classified(base.peer.readiness)) return current
            const own = yield* InterlinkPeerInputs.ownInput(db, inbox, presence, recipient, current, {
              type: "synthetic",
              delivery: marker === undefined ? payload.delivery : "steer",
            })
            if (own.type === "conflict") {
              yield* undeliverable(id, "conflicting input")
              return yield* row(id)
            }
            if (own.type === "none") {
              const verdict = yield* InterlinkPeerInputs.admission(db, base.peer, base.settings.peer.sampleAgeMs, {
                id,
                kind: current.kind === "task" ? "task" : "message",
              })
              if (verdict === "wait") return current
              if (verdict === "withdraw") {
                yield* InterlinkPeerInputs.withdrawEnded(db, id)
                return yield* row(id)
              }
            }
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
          // ACF: CP-ocp-113 (C27): a test cut between the enqueue and Interlink's settle; nothing in production.
          yield* InterlinkPeerScope.cut(base.peer, "il.admit.after-enqueue")
          const after = yield* presence(recipient, id)
          if (after.type !== "absent") yield* settle(id, after)
          // The wake rule (§2.5): taken in the admission's own section, never deferred. A passive notice never wakes.
          // Boot collects instead, and wakes after native recovery (§2.14).
          // wake is the row's own decision: false exactly for a passive stored notice (`notice`). A recipient with a parent
          // is woken live only inside its live run (CP-ocp-111); boot applies the same rule at its final wake.
          if (
            payload.wake &&
            after.type === "inbox" &&
            !session.revert &&
            !(yield* state.ordering.stopped(recipient)) &&
            (collect !== undefined || (yield* wakeable(session)))
          )
            yield* wakeOrCollect(recipient, collect, started)
          return yield* row(id)
        }),
      )

    const admitUnder = (recipient: SessionID, id: ID, collect?: Set<SessionID>, started?: Set<SessionID>) =>
      state.ordering.withLock(admitInGate(recipient, id, collect, started))

    const receipt = (current: Row | undefined, repeated: boolean, closed?: boolean, started?: boolean) =>
      current === undefined
        ? Effect.die(new Error("Interlink row vanished after its write"))
        : Effect.succeed<Receipt>({
            id: current.id,
            kind: current.kind,
            recipient: current.recipient_session,
            ...(current.task === null ? {} : { task: current.task }),
            ...(closed === undefined ? {} : { closed }),
            ...(started === true ? { started } : {}),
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
      readonly child?: boolean
    }): InterlinkSql.Payload => {
      const relation = { kind: input.kind, ...(input.task === undefined ? {} : { task: input.task }) }
      const from = InterlinkIdentity.label(input.sender.identity)
      const label = InterlinkText.label({ kind: input.kind, from, task: input.task, child: input.child, at: input.at })
      return {
        type: "synthetic",
        text: `${label}\n${input.prompt}`,
        description: input.description ?? `Interlink: ${input.kind} ${from}`,
        metadata: metadata(origin(input.sender, relation, input.at)),
        delivery: input.delivery,
        wake: true,
      }
    }

    /**
     * ACF: CP-ocp-113 (K 6.1-6.2; CP-ocp-113 4 item 12): a remote input's payload. K writes the whole origin: channel
     * `interlink-peer` with `attested` (its service, host and context from N's authenticated connection, its session
     * and identity as the sender reported them, the label written once from this service's verified view), never
     * `sender`. A peer item carries no metadata of its own, so nothing a member sends can name a sender, a relation or
     * a passive-notice marker: K 3.2's strict strip holds by construction.
     */
    const peerPayload = (input: {
      readonly kind: "task" | "return" | "message" | "notice"
      readonly attested: AcfOrigin.Attested
      readonly task?: ID
      readonly prompt: string
      readonly delivery: SessionInbox.Delivery
      readonly at: number
      /** The sender's own sending time, epoch milliseconds, when it parses. */
      readonly sentAt?: number
      /** The sending server's label, for the "sent … (its clock)" note. */
      readonly server: string
      /** At A (K 5.3): false for a passive return or notice, which is stored and never wakes. */
      readonly wake?: boolean
      /** At A (K 5.3): where the item falls in its task's history, said on the label's line. */
      readonly history?: string
    }): InterlinkSql.Payload => {
      const relation = { kind: input.kind, ...(input.task === undefined ? {} : { task: input.task }) }
      const label = InterlinkText.peer.label({
        kind: input.kind,
        from: input.attested.label,
        task: input.task,
        at: input.at,
        sentAt: input.sentAt,
        server: input.server,
      })
      return {
        type: "synthetic",
        text: `${label}${input.history === undefined ? "" : ` ${input.history}`}\n${input.prompt}`,
        description: `Interlink: ${input.kind} ${input.attested.label}`,
        metadata: metadata({
          kind: "agent",
          channel: AcfOrigin.channels.peer,
          at: input.at,
          relation,
          attested: input.attested,
        }),
        delivery: input.delivery,
        wake: input.wake ?? true,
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
      created: Table.created,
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
     * Every caller runs it inside one transaction, so the measurement read ends at the close (MF-04).
     * ACF: CP-ocp-113 (C22): that transaction is `atomically`'s, the four lifecycle closes included, so a peer close
     * signals K's latch after its commit.
     */
    const closeTasks = (
      set: {
        readonly state: InterlinkSql.TaskState
        readonly reason?: string
        readonly time_closed: number
        /** What the close still owes, when its transaction cannot finish it (§2.4a). */
        readonly owed?: InterlinkSql.Owed
      },
      where: ReturnType<typeof and>,
    ) => {
      // ACF: CP-ocp-113 (K 2.8.3, C14). From `stored`, a peer row's close is marked as owing its report, never over
      // native debt; a cancel only when it is K's relationship end. Below `stored`, today's statement.
      const stored = InterlinkPeerScope.stored(base.peer.readiness)
      const marked =
        stored &&
        set.owed === undefined &&
        (set.state !== "cancelled" || set.reason === InterlinkPeerScope.RELATIONSHIP_ENDED)
      return db
        .update(Table)
        .set(marked ? { ...set, owed: reportMarker } : set)
        .where(and(where, eq(Table.state, OPEN)))
        .returning(closing)
        .all()
        .pipe(
          Effect.orDie,
          Effect.tap((closed) => (closed.length === 0 ? Effect.void : record(closed[0].recipient, closed))),
          // ACF: CP-ocp-113 (K 2.8.8): closing a peer row (no caller) marks the transaction's signal cell.
          Effect.tap((closed) =>
            stored && closed.some((item) => item.caller === null) ? InterlinkPeerScope.mark : Effect.void,
          ),
        )
    }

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

    /** Discharges an owed effect of this type (§2.4a); a row that owes nothing, or owes another kind, is unchanged. */
    const discharge = (id: ID, type: InterlinkSql.Owed["type"]) =>
      db
        .update(Table)
        .set({ owed: null })
        .where(and(eq(Table.id, id), sql`json_extract(${Table.owed}, '$.type') = ${type}`))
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
      /** The label names no task: the notice covers several inputs, which its text names. */
      readonly bare?: boolean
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
          text: `${InterlinkText.notice.label(input.bare ? undefined : input.task, at)}\n${input.text}`,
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

    return {
      row,
      byCall,
      presence,
      settle,
      undeliverable,
      wakeable,
      wakeOrCollect,
      admitInGate,
      admitUnder,
      receipt,
      origin,
      metadata,
      inputPayload,
      peerPayload,
      insert,
      inserted,
      timeline,
      closing,
      admission,
      unknownMeasure,
      measure,
      measured,
      record,
      closeTasks,
      // ACF: CP-ocp-113 (K 2.8.3): deletion's bulk update marks a peer message with the same term.
      messageReportMarker,
      withdraw,
      discharge,
      cancelInbox,
      told,
      notice,
      tellOnce,
      admitAll,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
