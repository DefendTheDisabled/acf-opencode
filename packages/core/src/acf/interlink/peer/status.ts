export * as InterlinkPeerStatus from "./status.js"

import { and, count, desc, eq, inArray, isNotNull, sql } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkText } from "../text.js"
import type { ID, PeerTaskView, RemoteTarget, SessionID } from "../contract.js"
import { InterlinkNetworkFormat } from "../network/format.js"
import type {
  ContextID,
  QueryAnswer,
  ServiceID,
  QueryObservation,
  QueryRequest,
  SessionActivity,
  SessionDescriptor,
} from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkPeerOutbox } from "./outbox.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (CP 2.11, 2.12, 2.16; K 8.1, 8.2; slice 7 (b)). `session_status`'s remote rows: the own view's
// tasks sent to other services and its link line; a held peer task's other party, shown and never linked; another
// service's sessions through `query`, never loading a project there; an outbox task's record, only to its own session
// (C15), and an expired return's text; and `peers`, the home's inventory with the one rollback-completion predicate.
// Read-only: nothing here writes, admits, asks or wakes.

const Out = InterlinkPeerTables.OutboxTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
const Receipts = InterlinkPeerTables.ReceiptTable
const Scopes = InterlinkPeerTables.ScopeTable
const OPEN_LIMIT = 20
/** At most this many items per kind in `peers`, then a count (CP 2.11). */
const PER_KIND = 50
/** K's margin past N's attempt deadline (K 2.5). */
const MARGIN = 2_000
const words = InterlinkText.peer.status

export const make = (base: InterlinkBase.Part, outbox: Pick<InterlinkPeerOutbox.Part, "due">) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const stored = () => InterlinkPeerScope.stored(peer.readiness)
    const label = (host: string | null, service: string, context: string) =>
      InterlinkPeerScope.serverLabel(peer, host, service, context)

    /**
     * N's disable-startup diagnostic (CP 2.8; K 2.8.2a): with the fact `absent`, N's memory-only `dispatchState()`
     * reading `off` with cause `not-active` is the disabled-startup marker's. Read from memory; no K rule follows.
     */
    const disabled = () => {
      if (peer.fact.type !== "absent") return undefined
      const state = peer.network?.dispatchState?.()
      return state?.type === "off" && state.failure.cause === "not-active" ? state.failure.observation : undefined
    }

    /**
     * The links line, from memory only, in every state (CP 2.11: below `stored` nothing else is read). With the
     * marker, the absent fact's own lines (never joined, and links off with K's generic cause) give N's diagnostic in
     * their place; K's own `starting` and `failed` lines stand.
     */
    const links = () => {
      const state = InterlinkPeerScope.linkState(peer)
      const diagnostic = state?.type === "not-joined" || state?.type === "links-off" ? disabled() : undefined
      if (diagnostic !== undefined)
        return [words.disabled(state?.type === "links-off" ? state.since : undefined, diagnostic)]
      if (state?.type === "not-joined" && peer.fact.type === "absent") return []
      return [words.links(state)]
    }

    /** Revision 8.4's summary: relationships whose last read reported a failure, since their first. */
    const unverified = () => {
      const entries = [...peer.unverified.values()]
      if (entries.length === 0) return []
      return [words.unverified(entries.length, Math.min(...entries.map((entry) => entry.since)))]
    }

    /** A held peer task's other party (CP 2.16): its session on its service, shown and never linked. */
    const heldFrom = Effect.fnUntraced(function* (id: string) {
      if (!stored()) return undefined
      const row = yield* db
        .select({
          sender: Rows.sender_session,
          service: Rows.peer_service,
          host: Rows.peer_host,
          context: Rows.peer_context,
          session: Rows.peer_session,
        })
        .from(Rows)
        .where(eq(Rows.id, id as ID))
        .get()
        .pipe(Effect.orDie)
      if (row === undefined || row.sender !== null || row.service === null) return undefined
      return words.party(row.session, label(row.host, row.service, row.context ?? ""))
    })

    /** The own view's remote part (K 8.1): open tasks and starts sent to other services, and the links. */
    const own = Effect.fnUntraced(function* (sessionID: SessionID) {
      if (!stored()) return [...links(), ...unverified()]
      const where = and(
        eq(Out.local_session, sessionID),
        inArray(Out.kind, ["task", "start"]),
        eq(Out.task_state, "open"),
      )
      const rows = yield* db
        .select()
        .from(Out)
        .where(where)
        .orderBy(desc(Out.time_created))
        .limit(OPEN_LIMIT)
        .all()
        .pipe(Effect.orDie)
      const total = (yield* db.select({ value: count() }).from(Out).where(where).get().pipe(Effect.orDie))?.value ?? 0
      return [
        ...(total === 0
          ? []
          : [
              words.sentTitle(total, rows.length),
              ...rows.map((row) => words.sent(row, label(row.peer_host, row.peer_service, row.context))),
            ]),
        ...links(),
        ...unverified(),
      ]
    })

    /** One call to N's `query` within its deadline; undefined when N gives none or no answer came. */
    const ask = (target: RemoteTarget, request: QueryRequest) =>
      peer.query === undefined
        ? Effect.succeed(undefined)
        : InterlinkPeerScope.bounded(
            peer
              .query(target.context, target.service, request)
              .pipe(Effect.map((value): QueryObservation | undefined => value)),
            peer.attemptDeadline + MARGIN,
            undefined,
            undefined,
          )
    const answered = <K extends QueryAnswer["kind"]>(
      observed: QueryObservation | undefined,
      kind: K,
    ): Extract<QueryAnswer, { kind: K }> | undefined =>
      observed?.type === "answer" && observed.answer.kind === kind
        ? (observed.answer as Extract<QueryAnswer, { kind: K }>)
        : undefined
    // K-T-OBSERVATION-TEXT (X1 M9): K's words from the type; only the other service's kernel's own text is shown.
    const unanswered = (observed: QueryObservation | undefined) =>
      observed?.type === "refused" && observed.decidedBy.component === "interlink"
        ? `${observed.reason} ${observed.revisit}`
        : InterlinkText.peer.observed(observed)

    const describe = (descriptor: SessionDescriptor, activity: SessionActivity | undefined, peerLabel: string) =>
      words.session(descriptor, activity, peerLabel)

    /** `mode: "session"` for a session on another service (CP 2.11): B's answer; nothing is loaded there. */
    const session = Effect.fnUntraced(function* (target: RemoteTarget) {
      const peerLabel = target.label ?? label(target.host, target.service, target.context)
      const sessionID = target.session!
      const observed = yield* ask(target, { kind: "session", sessionID })
      const answer = answered(observed, "session")
      if (answer === undefined) return [words.notAnswered(sessionID, peerLabel, unanswered(observed))]
      if (answer.session === null) return [words.noSession(sessionID, peerLabel)]
      const snapshot = answer.session
      if (snapshot.descriptor.sessionID === sessionID) peer.sessions.set(key(target), snapshot.descriptor)
      return [
        describe(snapshot.descriptor, snapshot.activity, peerLabel),
        words.between(snapshot.openTaskCount, snapshot.openTasksComplete),
        ...snapshot.openTasks.map((task) => words.task(task)),
      ]
    })
    const key = (target: RemoteTarget) => InterlinkPeerScope.remoteParty(target.service, target.session!)

    /** `mode: "active"` with another service (CP 2.11): its sessions this service may reach, through `query list`. */
    const active = Effect.fnUntraced(function* (target: RemoteTarget) {
      const peerLabel = target.label ?? label(target.host, target.service, target.context)
      const observed = yield* ask(target, { kind: "list", after: null, limit: PER_KIND })
      const answer = answered(observed, "list")
      if (answer === undefined) return [words.listNotAnswered(peerLabel, unanswered(observed))]
      // A `partial` list (slice 8, finding 6): the other service's bounded read ended first; native's own cue.
      return [
        words.listTitle(peerLabel, answer.sessions.length),
        ...answer.sessions.map((entry) => `- ${describe(entry.descriptor, entry.activity, peerLabel)}`),
        ...(answer.partial === true
          ? [InterlinkText.status.olderMayExist]
          : answer.nextAfter === null
            ? []
            : [words.listMore]),
      ]
    })

    /**
     * `mode: "task"` on an outbox task or start (C15): A's own record, shown only to the session that sent it, before
     * native's fallback, with the ID of the return it received (native reads its text). `withReturn` also asks B for
     * an expired return's text. Undefined: not an outbox task.
     */
    const task = Effect.fnUntraced(function* (sessionID: SessionID, id: string, withReturn: boolean) {
      if (!stored()) return undefined
      const row = yield* db
        .select()
        .from(Out)
        .where(eq(Out.id, id as ID))
        .get()
        .pipe(Effect.orDie)
      if (row === undefined || (row.kind !== "task" && row.kind !== "start")) return undefined
      if (row.local_session !== sessionID) return { lines: [words.notParty(id)], returnID: undefined }
      const peerLabel = label(row.peer_host, row.peer_service, row.context)
      // The outbox keeps the frozen Item itself (`records.ts` `outValues`).
      const payload = (row.payload as { payload?: { text?: string } } | null)?.payload
      const lines = [...words.record(row, peerLabel), "", "Prompt:", payload?.text ?? words.textGone]
      const returnID = row.return_id ?? undefined
      if (!withReturn) return { lines, returnID }
      const target: RemoteTarget = {
        service: row.peer_service as never,
        host: (row.peer_host ?? row.context.slice(5)) as never,
        context: row.context as never,
        reference: "",
      }
      const observed = yield* ask(target, { kind: "task", id: row.id as never, return: true })
      const answer = answered(observed, "task")
      const text =
        answer?.task.type === "decided" && answer.task.task !== null ? answer.task.task.returnText : undefined
      return {
        lines: [
          ...lines,
          "",
          text === undefined
            ? words.returnNotAnswered(peerLabel, unanswered(observed))
            : text.type === "available"
              ? `Return (from ${peerLabel}):\n${text.text}`
              : words.returnText(text.type, "code" in text ? text.code : undefined),
        ],
        returnID,
      }
    })

    /** `report`'s remote part: tasks sent to other services, counted apart from local ones (CP 2.11). */
    const report = Effect.fnUntraced(function* () {
      if (!stored()) return []
      const rows = yield* db
        .select({ state: Out.task_state, value: count() })
        .from(Out)
        .where(inArray(Out.kind, ["task", "start"]))
        .groupBy(Out.task_state)
        .all()
        .pipe(Effect.orDie)
      return rows.length === 0
        ? []
        : [words.reportRemote(rows.map((row) => ({ state: row.state ?? "open", count: row.value })))]
    })

    /**
     * `peers` (CP 2.11): the home's inventory, local records only, counts and states, never another session's text.
     * Below `stored` it answers from memory. After a retirement it shows the one rollback-completion predicate (CP
     * 2.12): every scope ended and swept with no pending receipt; no peer row pending; no open peer task; no report due;
     * no re-admittable absence.
     */
    const peers = Effect.fnUntraced(function* () {
      if (!stored()) return [...links(), words.notStored(peer.readiness, peer.failed)]
      const items = yield* db
        .select()
        .from(Out)
        .where(inArray(Out.delivery, ["owed", "uncertain"]))
        .orderBy(desc(Out.time_created))
        .all()
        .pipe(Effect.orDie)
      const byKind = new Map<string, typeof items>()
      for (const item of items) byKind.set(item.kind, [...(byKind.get(item.kind) ?? []), item])
      const sent = yield* db
        .select({ value: count() })
        .from(Out)
        .where(and(inArray(Out.kind, ["task", "start"]), eq(Out.task_state, "open"), eq(Out.admission, "accepted")))
        .get()
        .pipe(Effect.orDie)
      const peerRows = and(sql`${Rows.sender_session} IS NULL`, isNotNull(Rows.peer_service))
      const held = yield* db
        .select({ value: count() })
        .from(Rows)
        .where(and(peerRows, eq(Rows.kind, "task"), eq(Rows.state, "open")))
        .get()
        .pipe(Effect.orDie)
      const pendingRows = yield* db
        .select({ value: count() })
        .from(Rows)
        .where(and(peerRows, eq(Rows.admitted, "pending")))
        .get()
        .pipe(Effect.orDie)
      const copies = yield* db
        .select({ value: count() })
        .from(Rows)
        .where(and(peerRows, eq(Rows.admitted, "admitted"), isNotNull(Rows.payload)))
        .get()
        .pipe(Effect.orDie)
      const receipts = yield* db
        .select({ value: count() })
        .from(Receipts)
        .where(eq(Receipts.decision, "pending"))
        .get()
        .pipe(Effect.orDie)
      const scopes = yield* db.select().from(Scopes).all().pipe(Effect.orDie)
      const due = yield* outbox.due()
      const retired = peer.fact.type === "retired"
      const notable = scopes.filter(
        (scope) =>
          scope.state !== "valid" ||
          // On a retired home a valid scope is listed: the retirement did not end it, so no proof of its end (CP 2.12).
          retired ||
          scope.swept === false ||
          peer.unverified.has(InterlinkPeerScope.scopeKey(scope.peer_service, scope.context)),
      )
      const lines = [
        ...links(),
        ...unverified(),
        words.itemsTitle(items.length),
        ...[...byKind].flatMap(([kind, list]) => [
          ...list
            .slice(0, PER_KIND)
            .map((item) => words.item(item, label(item.peer_host, item.peer_service, item.context))),
          ...(list.length > PER_KIND ? [words.more(list.length - PER_KIND, kind)] : []),
        ]),
        words.relationships(sent?.value ?? 0, held?.value ?? 0),
        words.counts({
          receipts: receipts?.value ?? 0,
          waiting: pendingRows?.value ?? 0,
          due,
          copies: copies?.value ?? 0,
        }),
        ...notable.map((scope) => {
          const sample = peer.unverified.get(InterlinkPeerScope.scopeKey(scope.peer_service, scope.context))
          return words.scope(scope, label(null, scope.peer_service, scope.context), sample, retired)
        }),
      ]
      if (peer.fact.type !== "retired") return lines
      const done =
        scopes.every((scope) => scope.state === "ended" && scope.swept === true) &&
        (receipts?.value ?? 0) === 0 &&
        (pendingRows?.value ?? 0) === 0 &&
        (held?.value ?? 0) === 0 &&
        due === 0 &&
        (copies?.value ?? 0) === 0
      return [
        ...lines,
        words.completion(peer.fact.revokedAt, done, {
          scopes: scopes.length,
          unswept: scopes.filter((scope) => scope.state !== "ended" || scope.swept !== true).length,
          receipts: receipts?.value ?? 0,
          pending: pendingRows?.value ?? 0,
          open: held?.value ?? 0,
          due,
          copies: copies?.value ?? 0,
        }),
      ]
    })

    /**
     * The window's `peerTasks` (CP 2.16): this session's open tasks with other services, held here or sent from here,
     * read from K's records only. Nothing is asked of the other service and nothing is looked up locally.
     */
    const view = Effect.fnUntraced(function* (sessionID: SessionID) {
      if (!stored()) return []
      const held = yield* db
        .select({
          id: Rows.id,
          created: Rows.time_created,
          service: Rows.peer_service,
          host: Rows.peer_host,
          context: Rows.peer_context,
        })
        .from(Rows)
        .where(
          and(
            sql`${Rows.sender_session} IS NULL`,
            isNotNull(Rows.peer_service),
            eq(Rows.kind, "task"),
            eq(Rows.state, "open"),
            eq(Rows.recipient_session, sessionID),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const sent = yield* db
        .select()
        .from(Out)
        .where(and(eq(Out.local_session, sessionID), inArray(Out.kind, ["task", "start"]), eq(Out.task_state, "open")))
        .all()
        .pipe(Effect.orDie)
      return [
        ...held.map(
          (row): PeerTaskView => ({
            id: row.id,
            direction: "held",
            kind: "task",
            sessionID,
            service: row.service!,
            label: label(row.host, row.service!, row.context ?? ""),
            created: row.created,
          }),
        ),
        ...sent.map(
          (row): PeerTaskView => ({
            id: row.id,
            direction: "sent",
            kind: row.kind === "start" ? "start" : "task",
            sessionID,
            service: row.peer_service,
            label: label(row.peer_host, row.peer_service, row.context),
            ...(row.peer_session === null
              ? {}
              : {
                  holder: row.peer_session,
                  reference: InterlinkNetworkFormat.formatReference({
                    kind: "session",
                    serviceID: row.peer_service as ServiceID,
                    sessionID: row.peer_session as never,
                    contextID: row.context as ContextID,
                  }),
                }),
            delivery: row.delivery as NonNullable<PeerTaskView["delivery"]>,
            ...(row.admission === null ? {} : { admission: row.admission as NonNullable<PeerTaskView["admission"]> }),
            created: row.time_created,
          }),
        ),
      ]
    })

    return { heldFrom, own, session, active, task, report, peers, view }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
