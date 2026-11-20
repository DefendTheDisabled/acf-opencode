export * as InterlinkLifecycle from "./lifecycle.js"

import { and, asc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm"
import { Cause, Duration, Effect, Fiber, Option } from "effect"
import type { SessionError } from "@opencode/schema/session-error"
import { SessionInbox } from "../../session/inbox.js"
import { SessionNotice } from "../../session/notice.js"
import { SessionMessageTable } from "../../session/sql.js"
import { InterlinkSql } from "./tables.js"
import { InterlinkText } from "./text.js"
import {
  Table,
  OPEN,
  live,
  type ID,
  type SessionID,
  type Row,
  type Interface,
  type StopClosure,
  type Notified,
} from "./contract.js"
import type { InterlinkBase } from "./base.js"
import type { InterlinkRows } from "./rows.js"
import type { InterlinkReads } from "./reads.js"
import type { InterlinkSend } from "./send.js"
import type { InterlinkGates } from "./gates.js"
import { InterlinkPeerInputs } from "./peer/inputs.js"
import { InterlinkPeerScope } from "./peer/scope.js"
import { InterlinkPeerTables } from "./peer/tables.js"

// Lifecycle: the reply tool withdrawn, the presence reconcile, deletion, Stop capture and boot. One of the
// AcfInterlink service's parts (CP-ocp-103); service.ts composes them.

export const make = (
  base: InterlinkBase.Part,
  rowPart: InterlinkRows.Part,
  readPart: InterlinkReads.Part,
  sendPart: InterlinkSend.Part,
  gatePart: InterlinkGates.Part,
  /** ACF: CP-ocp-113 (slice 6). K's repair after storage, up to `classified` (`il/peer/boot.ts`); absent, it stops at `stored`. */
  classify?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const settings = base.settings
    const db = base.db
    const store = base.store
    const execution = base.execution
    const inbox = base.inbox
    const scope = base.scope
    const state = base.state
    const now = base.now
    const atomically = base.atomically
    const row = rowPart.row
    const presence = rowPart.presence
    const undeliverable = rowPart.undeliverable
    const wakeable = rowPart.wakeable
    const admitUnder = rowPart.admitUnder
    const record = rowPart.record
    const closeTasks = rowPart.closeTasks
    const withdraw = rowPart.withdraw
    const discharge = rowPart.discharge
    const notice = rowPart.notice
    const tellOnce = rowPart.tellOnce
    const admitAll = rowPart.admitAll
    const loaded = readPart.loaded
    const reach = readPart.reach
    const ruledModel = readPart.ruledModel
    const finishCancel = sendPart.finishCancel
    const unfinishedCancel = sendPart.unfinishedCancel
    const cancelEntry = sendPart.cancelEntry
    const finishFirst = sendPart.finishFirst
    const limits = gatePart.limits
    // ---- §2.7 reply tool withdrawn -----------------------------------------------------------------------------

    const holding = (sessionID: SessionID) =>
      db
        .select({ id: Table.id })
        .from(Table)
        .where(and(eq(Table.recipient_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")))
        .all()
        .pipe(Effect.orDie)

    /**
     * Read first (ISC 308): one indexed existence read outside any gate or transaction, so a native event about a
     * session Interlink has no row for costs that read and nothing more. It reads rows, not the Location's switch:
     * rows kept from an earlier period with the switch on still need their deletion or undo handled.
     */
    const touches = (column: typeof Table.recipient_session | typeof Table.sender_session, sessionID: SessionID) =>
      db
        .select({ id: Table.id })
        .from(Table)
        .where(eq(column, sessionID))
        .limit(1)
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((found) => found !== undefined),
        )

    const replyTool: Interface["replyTool"] = Effect.fn("AcfInterlink.replyTool")(function* (sessionID, known) {
      if (!state.ready) return
      if ((yield* holding(sessionID)).length === 0) return
      // Read once: the check below needs it, and the callers' notice names the agent the holder now runs.
      const session = yield* store.get(sessionID)
      // A deleted holder is handled by the deletion rules. A Location that cannot be read now is not evidence the
      // tool was withdrawn.
      const read =
        known !== undefined || session === undefined
          ? undefined
          : yield* reach(session).pipe(Effect.orElseSucceed((): InterlinkReads.Reach => ({ reachable: true })))
      const sees = known ?? read?.reachable ?? true
      if (sees) return
      // ISC 551 C3: for a holder whose agent has a model rule concerning Interlink, the notice names the selected model
      // the tool was judged on; otherwise it is the native text. A close another read decided reads only that name.
      const model =
        read !== undefined
          ? read.model
          : session === undefined
            ? undefined
            : yield* ruledModel(session).pipe(Effect.orElseSucceed(() => undefined))
      const at = yield* now
      // In the holder's gate, so no admission of these inputs falls between the decision and the withdrawal.
      const decided = yield* SessionInbox.serialized(
        sessionID,
        // ACF: CP-ocp-113 (C22): `atomically`, the same transaction, so a peer close signals K after its commit.
        atomically(
          Effect.gen(function* () {
            const closed = yield* closeTasks(
              { state: "closed", reason: "no return tool", time_closed: at },
              and(eq(Table.recipient_session, sessionID), eq(Table.kind, "task")),
            )
            if (closed.length === 0) return []
            // Withdraw only what Interlink alone would still admit: an ordinary input still `pending`, whose
            // admission re-reads this row in this gate. A new session's first task is admitted by native
            // `Session.prompt`, which never reads it, so while its input is `pending` no closer writes its input
            // fact; the first-task step settles it from native presence, honouring this close: delivered, with no
            // wake, as after a Stop (§2.4a, §2.7; OE-01).
            yield* withdraw(
              closed.filter((item) => !item.created).map((item) => item.id),
              ["pending"],
            )
            return yield* Effect.forEach(closed, (item) =>
              item.caller === null
                ? Effect.succeed(undefined)
                : tellOnce({
                    kind: "unanswerable",
                    recipient: item.caller,
                    task: item.id,
                    text: InterlinkText.notice.noReturnTool(item.id, session?.agent, model),
                    passive: false,
                  }),
            )
          }),
        ),
      )
      yield* admitAll(decided)
    })

    // ---- §2.10 presence reconcile ------------------------------------------------------------------------------

    /**
     * The presence reconcile of one recipient, in its gate. It acts on any of the recipient's rows, whenever written:
     * each step's evidence (a cancel still owed; an admitted input gone from both inbox and transcript; an open task
     * whose read input left the transcript) means the same for a current row as for an old one, and every live writer
     * of that evidence holds this gate. `before`, given by boot, limits only which re-admissions boot wakes (CF-03);
     * a notice decided here wakes by its own rule, whatever the age of the row it is about (OE-02).
     */
    const reconcileIn = Effect.fnUntraced(function* (sessionID: SessionID, collect?: Set<SessionID>, before?: number) {
      if (!state.ready) return [] as ID[]
      // Every step below acts on rows whose recipient is this session; with none, the gate is never taken.
      if (!(yield* touches(Table.recipient_session, sessionID))) return [] as ID[]
      const result = yield* SessionInbox.serialized(
        sessionID,
        Effect.gen(function* () {
          const readmitted: ID[] = []
          const decided: Notified[] = []
          const session = yield* store.get(sessionID)
          if (session === undefined) return { readmitted, decided }
          // A cancel's recipient side still owed (§2.4a), whatever native promotion did meanwhile (CF-01). A first task
          // still under preparation is left to its first-task step.
          const owed = yield* db
            .select()
            .from(Table)
            .where(and(eq(Table.recipient_session, sessionID), sql`${Table.owed} IS NOT NULL`))
            .all()
            .pipe(Effect.orDie)
          for (const current of owed.filter(unfinishedCancel)) {
            const told = yield* finishCancel(sessionID, current)
            if (told !== undefined) decided.push(told)
          }
          // Re-admit: still `admitted` (not read, not withdrawn) yet absent from both inbox and transcript, so a
          // revert deleted it. Once, under its original ID, in original order. A cancelled input is never among them:
          // its close recorded the cancel as owed, finished above.
          const admitted = yield* db
            .select()
            .from(Table)
            .where(and(eq(Table.recipient_session, sessionID), eq(Table.admitted, "admitted")))
            .orderBy(asc(Table.enqueued_seq))
            .all()
            .pipe(Effect.orDie)
          for (const current of admitted) {
            if ((yield* presence(sessionID, current.id)).type !== "absent") continue
            // ACF: CP-ocp-113 (C23, K 2.8.5): the undo site, for a peer input absent after a revert: wait, withdraw
            // ('relationship ended'), or let native re-admit it.
            if (InterlinkPeerScope.peerInput(current)) {
              const verdict = yield* InterlinkPeerInputs.admission(db, base.peer, settings.peer.sampleAgeMs, {
                id: current.id,
                kind: current.kind === "task" ? "task" : "message",
              })
              if (verdict === "wait") continue
              if (verdict === "withdraw") {
                yield* InterlinkPeerInputs.withdrawEnded(db, current.id)
                continue
              }
            }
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
            if (
              collect !== undefined &&
              payload.wake &&
              !session.revert &&
              (before === undefined || current.time_created < before)
            )
              collect.add(sessionID)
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
            // ACF: CP-ocp-113 (C22): `atomically`, the same transaction, so a peer close signals K after its commit.
            const told = yield* atomically(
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
            )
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
      const recipient = yield* touches(Table.recipient_session, sessionID)
      if (!recipient && !(yield* touches(Table.sender_session, sessionID))) return
      const at = yield* now
      // A recipient deleted: its open tasks close `closed (deleted)`, unread inputs become undeliverable with the
      // payload cleared, and the callers are told.
      // ACF: CP-ocp-113 (C22): `atomically`, the same transaction, so a peer close signals K after its commit.
      const decided = !recipient
        ? []
        : yield* atomically(
            Effect.gen(function* () {
              // The deleted session's rows are gone, so its window is empty and its tasks' models unknown.
              const closed = yield* closeTasks(
                { state: "closed", reason: "deleted", time_closed: at },
                and(eq(Table.recipient_session, sessionID), eq(Table.kind, "task")),
              )
              // ACF: CP-ocp-113 (K 2.8.3): from `stored`, a peer message's report is marked owed, as `undeliverable`
              // marks it; a task's by `closeTasks` above.
              const marked = InterlinkPeerScope.stored(base.peer.readiness)
              yield* db
                .update(Table)
                .set({
                  admitted: "undeliverable",
                  admitted_reason: "deleted",
                  payload: null,
                  ...(marked ? { owed: rowPart.messageReportMarker } : {}),
                })
                .where(and(eq(Table.recipient_session, sessionID), inArray(Table.admitted, live)))
                .run()
                .pipe(Effect.orDie)
              if (marked) yield* InterlinkPeerScope.mark
              // A cancel's owed recipient side ends with its recipient; what a caller is owed stays (§2.4a).
              yield* db
                .update(Table)
                .set({ owed: null })
                .where(
                  and(eq(Table.recipient_session, sessionID), sql`json_extract(${Table.owed}, '$.type') = 'cancel'`),
                )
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
          )
      // A caller deleted: its open tasks are cancelled as by a cancel; a recipient that already read one is told.
      const sent = yield* db
        .select({ id: Table.id })
        .from(Table)
        .where(and(eq(Table.sender_session, sessionID), eq(Table.kind, "task"), eq(Table.state, OPEN)))
        .all()
        .pipe(Effect.orDie)
      yield* admitAll(decided)
      // ACF: CP-ocp-113 (C10, narrowed): each through the shared cancel entry, which admits what it decided, then
      // finishes a first task whose cancel was already owed (a cancel that closed it before this select) when no
      // finisher runs. A close this deletion wins itself is unchanged.
      yield* Effect.forEach(
        sent,
        (item) =>
          cancelEntry(item.id, { reason: "caller deleted" }, InterlinkText.notice.callerDeleted(item.id), false),
        { discard: true },
      )
    })

    // ---- §2.8 withdrawal by the user ---------------------------------------------------------------------------

    /**
     * Finishes what a withdrawal by the user still owes (§2.4a): the native withdrawal's projector closed the task and
     * recorded it as owed in that withdrawal's own transaction, with the withdrawal event's position. In one
     * transaction: the task's measurements up to that position, the caller's notice, and the discharge. The
     * committed-stream subscriber calls this, and boot does for a withdrawal whose subscriber step a crash cut off;
     * both measure the same window (OE-03).
     */
    const withdrawn = Effect.fnUntraced(function* (id: ID, collect?: Set<SessionID>) {
      if (!state.ready) return
      // Read first (ISC 308): a native cancellation of an input Interlink never wrote, or of one that owes nothing,
      // ends at this primary-key read, before any transaction. The transaction below reads the row again.
      if ((yield* row(id))?.owed?.type !== "withdrawal") return
      const told = yield* atomically(
        Effect.gen(function* () {
          const current = yield* row(id)
          if (current === undefined || current.owed?.type !== "withdrawal") return undefined
          yield* record(current.recipient_session, [current], current.owed.seq)
          const caller = current.sender_session
          const told =
            caller === null || (yield* store.get(caller)) === undefined
              ? undefined
              : yield* tellOnce({
                  kind: "closed",
                  recipient: caller,
                  task: id,
                  text: InterlinkText.notice.withdrawn(id),
                  passive: false,
                })
          // ACF: CP-ocp-113 (K 2.8.3 item 5, C22): from `stored`, a peer row's withdrawal debt becomes its report duty
          // in this transaction, which signals K after its commit. Below `stored` it is discharged as before; the
          // duty is derived from the row's facts (`reportDue`), so the backstop still finds it.
          if (InterlinkPeerScope.peerInput(current) && InterlinkPeerScope.stored(base.peer.readiness)) {
            yield* db
              .update(Table)
              .set({ owed: { type: "report" } })
              .where(and(eq(Table.id, id), sql`json_extract(${Table.owed}, '$.type') = 'withdrawal'`))
              .run()
              .pipe(Effect.orDie)
            yield* InterlinkPeerScope.mark
          } else yield* discharge(id, "withdrawal")
          return told
        }),
      )
      yield* admitAll([told], collect)
    })

    // ---- §2.8 Stop capture ---------------------------------------------------------------------------------------

    // ---- §2.8 a recipient's turn ends in failure (ISC 517) -----------------------------------------------------

    /**
     * After native `Execution.Failed` commits: each sender with an open task held by the session, or a message that
     * the failed turn read or left waiting, is told once, in one notice. Tasks stay open (tasks survive errors); a
     * return closed its task and is not named. The notice wakes the sender unless the sender's own last turn failed
     * too, so two peers on a failing provider do not wake each other in a loop. Read first (ISC 308): a session with
     * no Interlink row costs one indexed read.
     */
    const failed = Effect.fn("AcfInterlink.failed")(function* (
      sessionID: SessionID,
      failure: { readonly seq: number; readonly error: SessionError.Error },
    ) {
      if (!state.ready) return
      if (!(yield* touches(Table.recipient_session, sessionID))) return
      // The failed turn runs from the session's previous idle marker to this one, which sits at the event's sequence.
      const previous = yield* db
        .select({ seq: sql<number | null>`max(${SessionMessageTable.seq})` })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "idle"),
            lt(SessionMessageTable.seq, failure.seq),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      const since = previous?.seq ?? 0
      const items = yield* db
        .select({ id: Table.id, kind: Table.kind, sender: Table.sender_session })
        .from(Table)
        .where(
          and(
            eq(Table.recipient_session, sessionID),
            or(
              and(eq(Table.kind, "task"), eq(Table.state, OPEN)),
              and(
                eq(Table.kind, "message"),
                or(
                  inArray(Table.admitted, live),
                  and(eq(Table.admitted, "read"), gt(Table.read_seq, since), lte(Table.read_seq, failure.seq)),
                ),
              ),
            ),
          ),
        )
        .orderBy(asc(Table.time_created), asc(Table.id))
        .all()
        .pipe(Effect.orDie)
      const senders = new Map<SessionID, { tasks: ID[]; messages: ID[] }>()
      for (const item of items) {
        if (item.sender === null) continue
        const group = senders.get(item.sender) ?? { tasks: [], messages: [] }
        if (item.kind === "task") group.tasks.push(item.id)
        if (item.kind === "message") group.messages.push(item.id)
        senders.set(item.sender, group)
      }
      const error = InterlinkText.providerError(failure.error)
      // One notice per sender per failure, by grouping. No key guards a second handling: the committed stream delivers
      // each event once and nothing replays it (a notice lost to a crash is an accepted residual, §9).
      const decided: Notified[] = []
      for (const [sender, group] of senders) {
        const first = group.tasks[0] ?? group.messages[0]
        if (first === undefined) continue
        const session = yield* store.get(sender)
        // Notices go only to top-level senders (CP-ocp-111 §2.6): a subagent that messaged its parent learns of a failure
        // natively, through its parent's run, and holds no Interlink tool to act on a notice.
        if (session === undefined || session.parentID !== undefined) continue
        const id = yield* notice({
          kind: "failed",
          recipient: sender,
          task: first,
          text: InterlinkText.notice.failed({ recipient: sessionID, error, ...group }),
          passive: session.outcome === "failed",
          bare: true,
        })
        decided.push({ recipient: sender, id })
      }
      yield* admitAll(decided)
      // ACF: CP-ocp-113 (K 3.7): remote senders, after native's loop, in K's own transactions under K's own catch.
      const remote = items.filter((item) => item.sender === null)
      if (remote.length > 0)
        yield* sendPart.outbox
          .failureNotices(sessionID, { seq: failure.seq, error }, remote)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Interlink failure notices to remote senders were not written").pipe(
                    Effect.annotateLogs({ sessionID, cause: Cause.pretty(cause) }),
                  ),
            ),
          )
    })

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
        // ACF: CP-ocp-113 (C22): `atomically`, the same transaction, so a peer close signals K after its commit.
        return yield* atomically(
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
        )
      })
      return { held, commit, notify: (decided) => admitAll(decided) } satisfies StopClosure
    })

    // ---- §2.14 boot ------------------------------------------------------------------------------------------------

    /**
     * The stage's work in priority order: party checks and deletions; the presence reconcile and lost admissions;
     * owed effects to callers; decided notices. Every step re-reads its evidence when it runs and writes conditionally,
     * so a rerun after recovery is safe. The stage selects only rows from before this boot, so it never finishes an
     * in-flight call's admission or first task as a crashed one. The presence reconcile it runs for those recipients
     * also acts on their later rows, on evidence that means the same for a current row (`reconcileIn`). The cutoff
     * bounds what the stage selects and which re-admitted original inputs it wakes for (CF-03); a notice it decides,
     * even about a later row, follows that notice's own wake rule, as it would live (OE-02). There is no receipt check
     * (cut 3, disclosed in §2.14): a call a restart cut off after its admission can show as failed though delivered. A
     * task sent that way is listed among the sender's open tasks in `session_status`; a message sent again is an
     * ordinary extra input.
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
        yield* reconcileIn(id, collect, before)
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
      // 3. Owed effects to callers: a withdrawal by the user whose subscriber step a crash cut off (§2.4a).
      for (const item of rows.filter((entry) => entry.owed?.type === "withdrawal")) {
        yield* withdrawn(item.id, collect)
      }
      // 4. Decided notices not yet admitted.
      for (const item of rows.filter((entry) => entry.kind === "notice" && entry.admitted === "pending")) {
        yield* Effect.uninterruptible(admitUnder(item.recipient_session, item.id, collect))
      }
      return true
    })

    /** This boot: its start, the stage it began and the wakes that stage collects, for `afterRecovery`. */
    const started: {
      at: number
      stage?: Fiber.Fiber<boolean>
      wakes: Set<SessionID>
    } = { at: 0, wakes: new Set() }

    // ACF: CP-ocp-113 (K 2.8.1 step 2; slice 1). K's branch, forked by `detect` below, in this service's scope, beside
    // the stage and never joining native work. This slice's branch runs storage and stops at `stored`: native
    // `ensure` when the table is absent, the base step, then the peer tables. A failed step leaves K where it was,
    // flagged with its cause, while native runs.
    // Slice 6: after storage the branch runs K's private repair to `classified` (`classify`, from `il/peer/boot.ts`).
    // Each phase is skipped once done, so peer resume's one rerun starts at the step that failed.
    const peer = base.peer
    const branch = Effect.gen(function* () {
      if (peer.readiness === "storing") {
        yield* base.ensure
        yield* InterlinkPeerTables.baseStep(db)
        yield* InterlinkPeerTables.peerTables(db)
        yield* InterlinkPeerScope.advance(peer, "stored")
        yield* InterlinkPeerScope.cut(peer, "k.branch.after-storage")
      }
      if (classify !== undefined) yield* classify
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.gen(function* () {
              const step = peer.readiness === "storing" ? "storage" : "classification"
              peer.failed = { step, cause: Cause.pretty(cause), since: yield* now }
              yield* Effect.logError(`Interlink peer ${step} failed; native work continues`).pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              )
            }),
      ),
    )
    /**
     * Peer resume's first step (K 2.8.2): wait for the branch, then rerun it once from the step that failed. A
     * second failure leaves K where it stopped, its cause kept for the own view, until a restart.
     */
    const peerReady = Effect.gen(function* () {
      if (peer.branch !== undefined) yield* Fiber.join(peer.branch)
      if (peer.readiness === "off" || InterlinkPeerScope.classified(peer.readiness) || peer.failed === undefined) return
      peer.failed = undefined
      yield* branch
    })
    /** K's footprint: any of its peer tables. One catalog read. */
    const footprint = db
      .all<{
        name: string
      }>(
        sql.raw(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('_acf_interlink_out', '_acf_interlink_in', '_acf_interlink_scope')",
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tables) => tables.length > 0),
      )
    /**
     * K's detection (K 2.8.1 step 2), contained, before native's `!state.ready` return, so it runs whether or not the
     * native table exists. It forks K's branch on N's `active` or `retired` fact, which proves this home is or was
     * enrolled, or on K's footprint, found by one catalog read when native's table exists (a failed read is logged and
     * K stays `off`). An `unavailable` fact alone migrates nothing: K stays `off` and keeps N's cause in memory.
     * `storing` is set synchronously before the fork, so every transaction that starts after it owns a signal cell.
     */
    const detect = Effect.gen(function* () {
      if (peer.readiness !== "off") return
      const fact = peer.fact
      if (fact.type === "unavailable") peer.unavailable = fact.failure
      const proved = fact.type === "active" || fact.type === "retired"
      const found =
        !proved && state.ready
          ? yield* footprint.pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.gen(function* () {
                      // K's tables may exist, unread: a tool call meeting its work says so (the C1 amendment).
                      peer.failed = { step: "detection", cause: Cause.pretty(cause), since: yield* now }
                      yield* Effect.logError("Interlink peer detection failed; links stay off this boot").pipe(
                        Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                      )
                      return false
                    }),
              ),
            )
          : false
      if (!proved && !found) return
      yield* InterlinkPeerScope.advance(peer, "storing")
      peer.branch = yield* branch.pipe(Effect.forkIn(scope, { startImmediately: true }))
    })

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
      yield* detect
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
      // Wake each recipient of an input this boot admitted, under the live wake rule (§2.5): an idle one starts, and an
      // active one has its bell rung, as a live admission rings it. Its drain may already have passed its last inbox
      // check, and without the bell it would end with the input unread. A recipient with a parent is woken only inside
      // its live run, as on the live path (CP-ocp-111): a recovered, held parent is rung; one recovery did not resume,
      // or that has finished or is stopping, keeps the input stored and is never started.
      for (const id of wakes) {
        const session = yield* store.get(id)
        if (session === undefined || session.revert || (yield* state.ordering.stopped(id))) continue
        if (!(yield* wakeable(session))) continue
        yield* execution.wake(id)
      }
    })

    return {
      holding,
      replyTool,
      reconcileIn,
      reconcile,
      deleted,
      withdrawn,
      failed,
      captureStop,
      stage,
      started,
      boot,
      loadedHolders,
      afterRecovery,
      peerReady,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
