export * as InterlinkPeerQuery from "./query.js"

import { and, eq, isNull, or } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import type { SessionSchema } from "../../../session/schema.js"
import { InterlinkText } from "../text.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkReads } from "../reads.js"
import type {
  AuthenticatedMember,
  ContextID,
  Item,
  ItemID,
  OutcomeDelivery,
  PerTaskAnswer,
  QueryAnswer,
  QueryPeerObservation,
  QueryRequest,
  ReceiptEvidence,
  ReturnText,
  SessionID,
  TaskSnapshot,
  TaskSummary,
} from "../network/contract.js"
import { InterlinkNetworkCodec } from "../network/codec.js"
import type { InterlinkPeerFacts } from "./facts.js"
import { InterlinkPeerItems } from "./items.js"
import type { InterlinkPeerReceive } from "./receive.js"
import { InterlinkPeerReceipts } from "./receipts.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 4.4, 8.1, 8.2; CP-ocp-113 2.9, 2.11, 4 item 13; slice 4). B's `query`: answers from its own
// state for its own sessions, never building a cold project, while K is `linked`. `lookup`, `session` and `list`
// answer under the exposure policy (the constant "all" in 1a); `task` and `reconcile` are party-gated by the asking
// service and context through the receipt's key, never by a session; the seal is the only write (K 2.8.6).

type Session = SessionSchema.Info

const Rows = InterlinkPeerTables.PeerInterlinkTable
const Out = InterlinkPeerTables.OutboxTable

/** A `session` answer's open tasks between that session and the asker, as native status caps them. */
const OPEN_LIMIT = 20
/** `list`'s page bound, and the idle top-level rows one request reads at most (bounded work, no cold loads). */
const LIST_LIMIT = 50
const LIST_CANDIDATES = 200
/** A session's last activity, the store's `time_updated`: the order `list` pages in. */
const recency = (session: SessionSchema.Info) => DateTime.toEpochMillis(session.time.updated)

// ACF: CP-ocp-113 (slice 8, the guard-fitness review's finding 5). A return's text is answered while it meets the
// wire's own bounds, measured as N's codec measures them: its UTF-8 within an item's bound (the codec's `payloadText`),
// and the whole per-ID answer within N's per-ID bound (its `PerTaskAnswer`). A frozen return always meets both, its
// canonical frozen item being within the item bound; a holder's transcript text, or a legacy one, may not.
const encoder = new TextEncoder()
const utf8 = (text: string) => encoder.encode(text).byteLength
const fits = (answer: PerTaskAnswer) => utf8(JSON.stringify(answer)) <= InterlinkNetworkCodec.MAX_RESULT_BYTES

/**
 * A reconcile page's `remaining` (slice 8), by N's `correlateQuery` rule: every requested ID the page gives no usable
 * answer, in request order, so an `unavailable` entry stays due as well as the IDs past the page.
 */
export const remainingOf = (ids: readonly ItemID[], tasks: readonly PerTaskAnswer[]) => {
  const answered = new Set(tasks.filter((task) => task.type !== "unavailable").map((task) => task.id))
  return ids.filter((id) => !answered.has(id))
}

export const make = (
  base: InterlinkBase.Part,
  readPart: InterlinkReads.Part,
  receivePart: InterlinkPeerReceive.Part,
  facts: InterlinkPeerFacts.Part,
) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const stamp = (ms: number) => peer.items!.stamp(ms)
    const answer = (value: QueryAnswer): QueryPeerObservation => ({ type: "answer", answer: value })

    /**
     * Whether a session is answered at all (K 8.2): top level, and either loaded with Interlink on and its agent
     * resolved, or cold with a stored agent, judged on that alone and never loaded (native status's rule).
     */
    const visible = Effect.fnUntraced(function* (session: Session | undefined) {
      if (session === undefined || session.parentID !== undefined) return false
      if (!(yield* readPart.loaded(session))) return session.agent !== undefined && session.agent !== ""
      const read = yield* readPart
        .identify(session)
        .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined)))
      return read !== undefined && read.on && !read.missing
    })

    const found = Effect.fnUntraced(function* (sessionID: string) {
      const session = yield* base.store.get(sessionID as SessionSchema.ID)
      return (yield* visible(session)) ? session : undefined
    })

    /** Open tasks between the session and the asking service's sessions, both ways, in this context. */
    const between = Effect.fnUntraced(function* (session: Session, member: AuthenticatedMember) {
      const held = yield* db
        .select()
        .from(Rows)
        .where(
          and(
            eq(Rows.recipient_session, session.id),
            eq(Rows.kind, "task"),
            eq(Rows.state, "open"),
            eq(Rows.peer_service, member.serviceID),
            eq(Rows.peer_context, member.contextID),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const sent = yield* db
        .select()
        .from(Out)
        .where(
          and(
            eq(Out.local_session, session.id),
            or(eq(Out.kind, "task"), eq(Out.kind, "start")),
            or(isNull(Out.task_state), eq(Out.task_state, "open")),
            eq(Out.peer_service, member.serviceID),
            eq(Out.context, member.contextID),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const tasks: TaskSummary[] = [
        ...held.flatMap((row) =>
          row.peer_session === null
            ? []
            : [
                {
                  id: row.id,
                  callerSessionID: row.peer_session,
                  holderSessionID: session.id as SessionID,
                  state: { state: "open" as const },
                },
              ],
        ),
        ...sent.flatMap((row) =>
          row.peer_session === null
            ? []
            : [
                {
                  id: row.id,
                  callerSessionID: session.id as SessionID,
                  holderSessionID: row.peer_session,
                  state: { state: "open" as const },
                },
              ],
        ),
      ]
      return { tasks: tasks.slice(0, OPEN_LIMIT), total: tasks.length }
    })

    const lookup = Effect.fnUntraced(function* (sessionID: string, at: string) {
      const session = yield* found(sessionID)
      return {
        kind: "lookup",
        at,
        session: session === undefined ? null : yield* facts.descriptor(session),
      } satisfies QueryAnswer as QueryAnswer
    })

    const snapshot = Effect.fnUntraced(function* (sessionID: string, member: AuthenticatedMember, at: string) {
      const session = yield* found(sessionID)
      if (session === undefined) return { kind: "session", at, session: null } satisfies QueryAnswer as QueryAnswer
      const open = yield* between(session, member)
      return {
        kind: "session",
        at,
        session: {
          descriptor: yield* facts.descriptor(session),
          activity: yield* facts.activity(session),
          lastActivity: stamp(DateTime.toEpochMillis(session.time.updated)),
          openTasks: open.tasks,
          openTaskCount: open.total,
          openTasksComplete: open.total <= OPEN_LIMIT,
        },
      } satisfies QueryAnswer as QueryAnswer
    })

    /**
     * Contactable top-level sessions (K 8.2; slice 8, the guard-fitness review's finding 6). Running roots first, every
     * one read, as native status reads them (`il/status.ts`); then idle roots by last activity, newest first, paged
     * from the last session listed through the store's keyset. One request checks at most `LIST_CANDIDATES` idle rows
     * for visibility, fetching at most one more, plus the running roots it skips among them.
     * `nextAfter` names only a listed session; a cursor naming no session this service may contact continues nothing.
     * When the read ends before the page fills with idle rows left unread, the answer says `partial` (N 16.2: no
     * silent truncation), continuing from the last idle root listed, if any: a run of hidden rows that fills a whole
     * read ends the walk there, and older sessions are reached by ID. Pages are a recency view without a snapshot: a
     * session whose activity or running state changes between pages, and others with it, may be repeated or missed; a
     * fresh first page restarts in the current order.
     */
    const list = Effect.fnUntraced(function* (after: string | null, limit: number, at: string) {
      const cap = Math.min(Math.max(limit, 1), LIST_LIMIT)
      const sessions: Extract<QueryAnswer, { kind: "list" }>["sessions"] = []
      const page = (nextAfter: string | null, partial: boolean) =>
        ({
          kind: "list",
          at,
          sessions,
          nextAfter: nextAfter as SessionID | null,
          ...(partial ? { partial: true as const } : {}),
        }) satisfies QueryAnswer as QueryAnswer
      const listed = () => sessions.at(-1)?.descriptor.sessionID ?? null
      const add = Effect.fnUntraced(function* (session: Session) {
        if (!(yield* visible(session))) return false
        sessions.push({ descriptor: yield* facts.descriptor(session), activity: yield* facts.activity(session) })
        return true
      })
      const running = (yield* readPart.runningSessions())
        .filter((session) => session.parentID === undefined)
        .toSorted((a, b) => recency(b) - recency(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      const runningIDs = new Set(running.map((session) => session.id as string))
      // Where this page starts: after a listed running root, or after a listed idle one by its place in the keyset.
      const index = after === null ? -1 : running.findIndex((session) => session.id === after)
      const cursor = after === null || index >= 0 ? undefined : yield* found(after)
      if (after !== null && (index >= 0 ? !(yield* visible(running[index])) : cursor === undefined))
        return page(null, true)
      if (cursor === undefined) {
        for (const session of running.slice(index + 1)) {
          if (sessions.length === cap) return page(listed(), false)
          yield* add(session)
        }
      }
      // Idle rows only; enough read to know whether one is left past this request's budget, whatever the running
      // roots among them.
      const idleRows = (yield* base.store.list({
        parentID: null,
        order: "desc",
        limit: LIST_CANDIDATES + running.length + 1,
        ...(cursor === undefined
          ? {}
          : { anchor: { id: cursor.id, time: recency(cursor), direction: "next" as const } }),
      })).filter((session) => !runningIDs.has(session.id))
      const unread = idleRows.length > LIST_CANDIDATES
      // The last idle root listed here: where the next page continues. A running root is no place in the keyset.
      let idle: string | null = null
      for (const session of idleRows.slice(0, LIST_CANDIDATES)) {
        if (sessions.length === cap) return page(listed(), false)
        if (yield* add(session)) idle = session.id
      }
      // The page is full, with an idle row maybe left; or the source is exhausted; or the read ended first.
      if (sessions.length === cap) return page(unread ? listed() : null, false)
      return unread ? page(idle, true) : page(null, false)
    })

    /**
     * K 4.4's return text: the outbox's frozen return while it is kept, else the holder's own `interlink` call input
     * (`il/reads.ts` `text`'s third source), else unavailable.
     */
    const returnText = Effect.fnUntraced(function* (out: typeof Out.$inferSelect | undefined) {
      if (out === undefined) return { type: "unavailable", code: "record-missing" } satisfies ReturnText as ReturnText
      // Text N's codec cannot carry (a lone surrogate) is typed `malformed`, the rest of the answer kept.
      const bounded = (text: string, source: "outbox" | "holder-transcript"): ReturnText =>
        !text.isWellFormed()
          ? { type: "unavailable", code: "malformed" }
          : utf8(text) > InterlinkNetworkCodec.MAX_ITEM_BYTES
            ? { type: "unavailable", code: "oversize" }
            : { type: "available", text, source }
      // The outbox keeps the frozen Item itself (`records.ts` `outValues`), its digest in its own column.
      const item = out.payload as unknown as Item | null
      if (item !== null && item.kind === "return") return bounded(item.payload.text, "outbox")
      if (out.local_message !== null && out.local_call !== null) {
        const read = yield* readPart.toolParts(out.local_message as never)
        const part =
          read === undefined || read.sessionID !== out.local_session
            ? undefined
            : read.parts.find((item) => item.id === out.local_call && item.name === InterlinkText.name)
        const prompt =
          part === undefined || part.state.status === "streaming"
            ? undefined
            : readPart.field(part.state.input, "prompt")
        if (prompt !== undefined) return bounded(prompt, "holder-transcript")
      }
      return { type: "unavailable", code: "removed-from-history" } satisfies ReturnText as ReturnText
    })

    /** T's state at B, for a party (K 4.4's per-ID table). */
    const taskOf = Effect.fnUntraced(function* (row: InterlinkPeerTables.PeerRow, wantReturn: boolean) {
      const settlements = yield* db.select().from(Out).where(eq(Out.task, row.id)).all().pipe(Effect.orDie)
      const out =
        settlements.find((item) => item.notice_key === "return") ??
        settlements.find((item) => item.notice_key === "close")
      const outcomeDelivery: OutcomeDelivery | null =
        out === undefined
          ? null
          : {
              itemID: out.id,
              kind: out.kind === "return" ? "return" : "notice",
              state: out.delivery as OutcomeDelivery["state"],
              updatedAt: stamp(out.last_attempt_at ?? out.time_created),
              expiresAt: stamp(out.expires_at),
            }
      const holder = yield* base.store.get(row.recipient_session)
      return {
        holderSessionID: row.recipient_session as SessionID,
        state: InterlinkPeerItems.taskState(row, stamp),
        inputState: row.admitted,
        activity: holder === undefined ? null : yield* facts.activity(holder),
        outcomeDelivery,
        returnText: !wantReturn
          ? { type: "not-requested" }
          : row.state !== "returned"
            ? { type: "not-returned" }
            : yield* returnText(settlements.find((item) => item.notice_key === "return")),
        measurement: null,
      } satisfies TaskSnapshot as TaskSnapshot
    })

    /**
     * One ID, for the asking service only: B's receipt keyed by that service, in this context (K 8.2, F3 M5).
     * Another service, or an ID never seen, gets the same `no record`. An accepted result is sealed by this first
     * exposure, and only while `linked` (V5-H2).
     */
    const perTask = Effect.fnUntraced(function* (member: AuthenticatedMember, id: string, wantReturn: boolean) {
      const now = yield* base.now
      const observedAt = stamp(now)
      const receipt = yield* InterlinkPeerReceipts.receiptOf(db, member.serviceID, id)
      if (
        receipt === undefined ||
        receipt.context !== member.contextID ||
        (receipt.kind !== "task" && receipt.kind !== "start" && receipt.kind !== "cancel")
      )
        return { type: "no-record", id: id as ItemID, observedAt } satisfies PerTaskAnswer as PerTaskAnswer
      if (receipt.decision === "pending")
        return {
          type: "reserved",
          id: id as ItemID,
          kind: receipt.kind,
          digest: receipt.digest ?? "",
          observedAt,
          retryAfter: stamp(now + 10_000),
        } satisfies PerTaskAnswer as PerTaskAnswer
      const sealed =
        receipt.decision === "accepted" && receivePart.linked()
          ? yield* receivePart.seal(member.serviceID, id)
          : receipt
      const evidence = {
        itemID: id,
        kind: receipt.kind,
        digest: receipt.digest,
        decision: InterlinkPeerReceipts.finalOf(sealed)!,
      } as ReceiptEvidence
      const row =
        receipt.kind === "cancel" || receipt.row_id === null
          ? undefined
          : yield* db.select().from(Rows).where(eq(Rows.id, receipt.row_id)).get().pipe(Effect.orDie)
      const task = row === undefined || row.kind !== "task" ? null : yield* taskOf(row, wantReturn)
      const decided: Extract<PerTaskAnswer, { type: "decided" }> = {
        type: "decided",
        id: id as ItemID,
        receipt: evidence,
        task,
        observedAt,
      }
      // Only an available return text can carry the answer past N's per-ID bound; it is then answered unavailable.
      return (task === null || task.returnText.type !== "available" || fits(decided)
        ? decided
        : {
            ...decided,
            task: { ...task, returnText: { type: "unavailable", code: "oversize" } },
          }) satisfies PerTaskAnswer as PerTaskAnswer
    })

    /** K 3.2 step 1's local-host predicate, for a query: this host, the member's host, N's same-host provider. */
    const local = (member: AuthenticatedMember, context: ContextID, hostID: string) =>
      context === member.contextID &&
      context.startsWith("host:") &&
      context.slice("host:".length) === hostID &&
      member.hostID === hostID &&
      member.profile === "local-1a-v1"

    const query = Effect.fn("AcfInterlink.peer.query")(function* (
      member: AuthenticatedMember,
      context: ContextID,
      request: QueryRequest,
    ) {
      const self = peer.fact.type === "active" ? peer.fact.own : undefined
      if (!receivePart.linked() || self === undefined || peer.items === undefined)
        return (yield* receivePart.deferred(InterlinkText.peer.starting)) as QueryPeerObservation
      if (!local(member, context, self.hostID))
        return receivePart.refusal(InterlinkText.peer.otherHost, InterlinkText.peer.defaultRevisit)
      const at = stamp(yield* base.now)
      switch (request.kind) {
        case "lookup":
          return answer(yield* lookup(request.sessionID, at))
        case "session":
          return answer(yield* snapshot(request.sessionID, member, at))
        case "list":
          return answer(yield* list(request.after, request.limit, at))
        case "catalog":
          // CP-ocp-113 2.11: internal only in 1a, and nothing in 1a asks; a start names its agent instead.
          return receivePart.refusal(InterlinkText.peer.catalogNot, InterlinkText.peer.catalogRevisit)
        case "task":
          return answer({ kind: "task", at, task: yield* perTask(member, request.id, request.return) })
        case "reconcile": {
          const page = request.ids.slice(0, base.settings.peer.reconcilePage)
          const tasks = yield* Effect.forEach(page, (id) => perTask(member, id, request.return))
          return answer({ kind: "reconcile", at, tasks, remaining: remainingOf(request.ids, tasks) })
        }
      }
    })

    return { query }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
