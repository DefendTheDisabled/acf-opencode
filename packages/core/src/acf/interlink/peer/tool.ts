export * as InterlinkPeerTool from "./tool.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import { Refused, type ID, type RemoteParty, type RemoteSent, type SenderRef, type SessionID } from "../contract.js"
import type {
  CancelResult,
  ContextID,
  FinalDecision,
  HostID,
  ServiceID,
  TransportObservation,
} from "../network/contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkSend } from "../send.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 3.1 steps 7-8, 3.3, 3.5, 3.6 at A, 4.2 item 1; slice 5). What the `interlink` tool calls for
// its remote paths: the outbox row a call already wrote (L-076), the remote party of a task the session cites or
// cancels, the caller's and the holder's citing messages, the inline attempt of an item just written, and a cancel
// of the caller's own outbox task. Each written item makes its first attempt inline, after its commit, with no lock
// held; the tool result says what that attempt observed (K 4.2 item 1).

const Out = InterlinkPeerTables.OutboxTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
/** Native's declaration: the only one K reads below `stored`, when the peer columns may not exist. */
const Native = InterlinkSql.InterlinkTable
type OutRow = InterlinkPeerDispatch.OutRow

/** Final decisions that refused the item with no effect: the call refunds its pair slot (K 7.2, R-M8). */
const EFFECT_FREE = new Set(["refused", "tombstone", "closed-before-input"])

export const make = (base: InterlinkBase.Part, sendPart: InterlinkSend.Part, dispatch: InterlinkPeerDispatch.Part) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const stored = () => InterlinkPeerScope.stored(peer.readiness)
    const label = (row: {
      readonly peer_host: string | null
      readonly peer_service: string
      readonly context: string
    }) => InterlinkPeerScope.serverLabel(peer, row.peer_host, row.peer_service, row.context)

    /** An outbox row's tool result: from its first attempt's observation, or from its current state (L-076). */
    const describe = (row: OutRow, observation: TransportObservation | undefined, repeated: boolean): RemoteSent => {
      const peerLabel = label(row)
      const text = (() => {
        if (observation !== undefined) return InterlinkText.peer.sent(row, peerLabel, observation)
        if (row.delivery === "accepted") return InterlinkText.peer.sent(row, peerLabel, { type: "decided" })
        if (row.delivery === "refused" && row.refusal !== null)
          return InterlinkText.peer.outcome.refused(row, peerLabel, row.refusal as unknown as FinalDecision)
        if (row.delivery === "owed" || row.delivery === "uncertain")
          return InterlinkText.peer.sent(
            row,
            peerLabel,
            row.last_observation === null
              ? undefined
              : {
                  type: String(row.last_observation["type"]),
                  observation: String(row.last_observation["observation"] ?? ""),
                },
          )
        return `Interlink ${row.kind} ${row.id} to ${peerLabel}: ${row.delivery}. Its notice says what became of it.`
      })()
      return { id: row.id as ID, kind: row.kind, text, repeated }
    }

    /** The first attempt's result, or the call's refusal when B refused it with no effect (the slot is refunded). */
    const firstAttempt = Effect.fnUntraced(function* (row: OutRow) {
      const observed = yield* dispatch.sendNow(row)
      const observation = observed?.observation
      if (observation?.type === "decided" && EFFECT_FREE.has(observation.decision.type))
        return yield* new Refused({
          message: InterlinkText.peer.outcome.refused(row, label(row), observation.decision),
        })
      return describe((yield* dispatch.outRow(row.id)) ?? row, observation, false)
    })

    /** L-076: the outbox row this call already wrote, with its current state; nothing is attempted again. */
    const byCall = Effect.fnUntraced(function* (ref: { sessionID: SessionID; messageID: ID; callID: string }) {
      if (!stored()) return undefined
      const row = yield* db
        .select()
        .from(Out)
        .where(
          and(
            eq(Out.local_session, ref.sessionID),
            eq(Out.local_message, ref.messageID),
            eq(Out.local_call, ref.callID),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      return row === undefined ? undefined : describe(row, undefined, true)
    })

    /**
     * Below `stored` K reads none of its own tables, so a cited or cancelled task native's table holds as a peer task
     * (a NULL sender), or one native does not know while K may yet hold it, is refused with K's state: it never takes
     * a native path, which would answer `recipientGone`, `notHolder` or `unknownTask` (the co-owner's C1 amendment and
     * SHOULD). `holder` is false for a cancel, which native refuses to a holder anyway. Undefined: the native path.
     */
    const unstored = Effect.fnUntraced(function* (sessionID: SessionID, task: ID, holder: boolean) {
      const state = InterlinkPeerScope.unready(peer)
      if (state === undefined) return undefined
      const row = base.state.ready
        ? yield* db
            .select({ kind: Native.kind, sender: Native.sender_session, recipient: Native.recipient_session })
            .from(Native)
            .where(eq(Native.id, task))
            .get()
            .pipe(Effect.orDie)
        : undefined
      if (row !== undefined) {
        if (holder && row.kind === "task" && row.sender === null && row.recipient === sessionID)
          return yield* new Refused({ message: InterlinkText.refusal.peerUnready(task, state) })
        return undefined
      }
      if (state.type === "starting" || state.type === "failed")
        return yield* new Refused({ message: InterlinkText.refusal.unknownYet(task, state) })
      return undefined
    })

    /**
     * The remote party of a task the session names: its own outbox task (the caller, A), or a peer task it holds (the
     * holder, B); undefined for a native task, which takes the native path.
     */
    const party = Effect.fnUntraced(function* (sessionID: SessionID, task: ID) {
      if (!stored()) return yield* unstored(sessionID, task, true)
      const out = yield* dispatch.outRow(task)
      if (out !== undefined && (out.kind === "task" || out.kind === "start")) {
        if (out.local_session !== sessionID)
          return yield* new Refused({ message: InterlinkText.refusal.notParty(task) })
        return {
          side: "caller",
          task,
          ...(out.peer_session === null
            ? {}
            : { recipient: InterlinkPeerScope.remoteParty(out.peer_service, out.peer_session) as SessionID }),
          resources: out.resources !== null && out.resources.length > 0 ? [...out.resources] : [label(out)],
          label: label(out),
        } satisfies RemoteParty as RemoteParty
      }
      const row = yield* db.select().from(Rows).where(eq(Rows.id, task)).get().pipe(Effect.orDie)
      if (row === undefined || row.kind !== "task" || row.sender_session !== null || row.peer_service === null)
        return undefined
      if (row.recipient_session !== sessionID) return undefined
      const peerLabel = label({
        peer_host: row.peer_host,
        peer_service: row.peer_service,
        context: row.peer_context ?? "",
      })
      return {
        side: "holder",
        task,
        ...(row.peer_session === null
          ? {}
          : { recipient: InterlinkPeerScope.remoteParty(row.peer_service, row.peer_session) as SessionID }),
        resources: [peerLabel],
        label: peerLabel,
      } satisfies RemoteParty as RemoteParty
    })

    /**
     * A counted message citing a task across services (K 3.3): the holder's citation at B (a converted return, or a
     * message citing the task it holds), carrying the task's origin decision; or the caller's citation at A of its own
     * outbox task, held at the claim until that task is admitted (K 5.2). One outbox row per call; first attempt inline.
     */
    const cite = Effect.fnUntraced(function* (
      sender: SenderRef,
      remote: RemoteParty,
      input: { readonly prompt: string; readonly delivery?: "queue" | "steer"; readonly converted?: boolean },
    ) {
      const call = { message: sender.messageID, call: sender.callID }
      if (remote.side === "holder") {
        const written = yield* sendPart.outbox.recordSettlement(
          remote.task,
          { kind: "citation", prompt: input.prompt, delivery: input.delivery, call },
          sendPart.closable,
        )
        if (written.type === "refused")
          return yield* new Refused({
            message: InterlinkText.refusal.remoteReturn(remote.task, written.why, "message"),
          })
        if (written.type === "not-closable" || written.type === "returned")
          return yield* Effect.die(new Error(`a citation wrote ${written.type}`))
        const row = (yield* dispatch.outRow(written.id))!
        if (written.type === "existing") return describe(row, undefined, true)
        return yield* firstAttempt(row)
      }
      const out = (yield* dispatch.outRow(remote.task))!
      const port = peer.items
      if (port === undefined || out.peer_host === null)
        return yield* new Refused({ message: InterlinkText.refusal.remoteCitation(remote.task, "no-port") })
      const enqueued = yield* dispatch.enqueue({
        kind: "message",
        caller: sender.sessionID,
        call,
        service: out.peer_service as ServiceID,
        host: out.peer_host as HostID,
        context: out.context as ContextID,
        ...(out.peer_session === null ? {} : { session: out.peer_session as SessionID }),
        body: {
          kind: "message",
          payload: { type: "caller-citation", taskID: out.id, text: input.prompt, delivery: input.delivery ?? "steer" },
        },
        attestation: yield* port.attest(sender.sessionID),
        identity: sender.identity,
        resources: [],
        cites: out,
      })
      if (enqueued.type === "refused")
        return yield* new Refused({ message: InterlinkText.refusal.remoteCitation(remote.task, enqueued.why) })
      if (enqueued.type === "existing") return describe(enqueued.row, undefined, true)
      return yield* firstAttempt(enqueued.row)
    })

    /** The inline first attempt of an item the tool's call just wrote (the holder's return, K 3.5). */
    const attempt = Effect.fnUntraced(function* (id: ID) {
      const row = yield* dispatch.outRow(id)
      if (row === undefined) return undefined
      const observed = yield* dispatch.sendNow(row)
      return describe((yield* dispatch.outRow(id)) ?? row, observed?.observation, false)
    })

    /**
     * `interlink cancel` on the caller's own outbox task (K 3.6 at A): answered locally when the task was never
     * possibly exposed or is already closed, otherwise one cancel item, attempted inline. Undefined for a task that is
     * not in the outbox, which takes the native path.
     */
    const cancel = Effect.fnUntraced(function* (sessionID: SessionID, task: ID, reason: string | undefined) {
      if (!stored()) return yield* unstored(sessionID, task, false)
      const out = yield* dispatch.outRow(task)
      if (out === undefined || (out.kind !== "task" && out.kind !== "start")) return undefined
      if (out.local_session !== sessionID) return yield* new Refused({ message: InterlinkText.refusal.notParty(task) })
      const result = yield* dispatch.withdraw(task, reason)
      switch (result.type) {
        case "withdrawn":
          return InterlinkText.peer.withdrawn.beforeSent(task)
        case "cancelling":
          return InterlinkText.peer.withdrawn.cancelling(task)
        case "closed":
          return InterlinkText.peer.withdrawn.closed(task, result.view.state)
        case "requested": {
          const observation = "observed" in result ? result.observed?.observation : undefined
          if (observation?.type === "decided" && observation.decision.type === "accepted")
            return InterlinkText.peer.outcome.cancelled(task, label(out), observation.decision.result as CancelResult)
          return InterlinkText.peer.withdrawn.requested(task, label(out))
        }
        default:
          return undefined
      }
    })

    return { byCall, party, cite, attempt, cancel }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
