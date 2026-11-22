export * as InterlinkPeerTool from "./tool.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import path from "path"
import { Model } from "../../../model.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import {
  Refused,
  type ID,
  type RemoteAddress,
  type RemoteParty,
  type RemoteReach,
  type RemoteSent,
  type RemoteTarget,
  type SenderRef,
  type SessionID,
} from "../contract.js"
import type {
  CancelResult,
  ContextID,
  FinalDecision,
  HostID,
  ProjectSelector,
  QueryObservation,
  ServiceID,
  TransportObservation,
} from "../network/contract.js"
import { InterlinkNetworkFormat } from "../network/format.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkSend } from "../send.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import type { InterlinkPeerItems } from "./items.js"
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
const REFERENCE = "interlink://"
/** K's margin past N's attempt deadline before a call to N counts as unanswered (K 2.5). */
const MARGIN = 2_000
const parseModel = (value: string) => {
  try {
    return Model.Ref.parse(value)
  } catch {
    return undefined
  }
}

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
      return {
        id: row.id as ID,
        kind: row.kind,
        text,
        repeated,
        service: row.peer_service as ServiceID,
        ...(row.task === null ? {} : { task: row.task as ID }),
        delivery: row.delivery,
      }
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

    /**
     * Where a call carrying `service` or a peer reference leads (K 3.1 step 2; the lead's decision on revision 8.5): a
     * label resolves through N's `resolve` only, and zero or several matches refuse; a `srv_` ID and a reference
     * bypass it. From here on the ServiceID is the identity. This service, however named, is the local path.
     */
    const address = Effect.fnUntraced(function* (input: { readonly service?: string; readonly sessionID?: string }) {
      const n = InterlinkPeerScope.surface(peer)
      if (n === undefined)
        return yield* new Refused({
          message: InterlinkText.peer.unready(InterlinkPeerScope.linkState(peer) ?? { type: "not-joined" }, false),
        })
      const self = n.fact.own
      const words = InterlinkText.peer.address
      const fromSession = input.sessionID?.startsWith(REFERENCE)
        ? InterlinkNetworkFormat.parseReference(input.sessionID)
        : undefined
      if (fromSession !== undefined && fromSession.kind !== "session")
        return yield* new Refused({ message: words.notSession(input.sessionID!) })
      let service = fromSession?.serviceID
      let context = fromSession?.contextID
      let session = fromSession?.kind === "session" ? fromSession.sessionID : undefined
      let label: string | undefined
      if (input.service !== undefined) {
        const named = input.service.trim()
        let resolved: ServiceID
        if (named.startsWith(REFERENCE)) {
          const reference = InterlinkNetworkFormat.parseReference(named)
          if (reference.kind === "host") return yield* new Refused({ message: words.notService(named) })
          resolved = reference.serviceID
          context ??= reference.contextID
          if (reference.kind === "session") session ??= reference.sessionID
        } else if (InterlinkNetworkFormat.isServiceID(named)) resolved = named
        else {
          // N defines a label's normalization: K passes the label exactly as given and shows it trimmed.
          label = named
          const found = [...new Set(n.resolve(input.service, context))]
          if (found.length === 0) return yield* new Refused({ message: words.noService(named) })
          if (found.length > 1)
            return yield* new Refused({
              message: words.manyServices(
                named,
                found.map((id) =>
                  InterlinkNetworkFormat.formatReference({
                    kind: "service",
                    serviceID: id,
                    contextID: context ?? self.context,
                  }),
                ),
              ),
            })
          resolved = found[0]
        }
        if (service !== undefined && service !== resolved) return yield* new Refused({ message: words.conflict })
        service = resolved
      }
      const bare = fromSession === undefined ? input.sessionID : session
      if (service === undefined || service === self.serviceID)
        return {
          type: "local",
          ...(bare === undefined ? {} : { sessionID: bare as SessionID }),
        } satisfies RemoteAddress as RemoteAddress
      context ??= self.context
      // 1a: one context, this host's own (K 3.1 step 2; CP 2.2 step 1).
      if (context !== self.context || !context.startsWith("host:"))
        return yield* new Refused({ message: words.otherContext(context) })
      if (bare !== undefined && !InterlinkNetworkFormat.isSessionID(bare))
        return yield* new Refused({ message: words.notSession(bare) })
      const target = bare as SessionID | undefined
      const reference = InterlinkNetworkFormat.formatReference(
        target === undefined
          ? { kind: "service", serviceID: service, contextID: context }
          : { kind: "session", serviceID: service, sessionID: target, contextID: context },
      )
      return {
        type: "remote",
        service,
        host: context.slice(5) as HostID,
        context,
        ...(target === undefined ? {} : { session: target }),
        reference,
        ...(label === undefined ? {} : { label }),
      } satisfies RemoteAddress as RemoteAddress
    })

    /**
     * The target session's descriptor for the sender's rule (K 3.1 step 4): A's peer-session cache, else one `query
     * lookup` within N's attempt deadline. With neither, the send is refused at A: queueing is offered only for targets
     * A can authorize.
     */
    const lookup = Effect.fnUntraced(function* (target: RemoteTarget) {
      const sessionID = target.session!
      const key = InterlinkPeerScope.remoteParty(target.service, sessionID)
      const cached = peer.sessions.get(key)
      if (cached !== undefined) return cached
      const peerLabel =
        target.label ?? label({ peer_host: target.host, peer_service: target.service, context: target.context })
      const words = InterlinkText.peer.lookup
      const ask = peer.query
      const observed =
        ask === undefined
          ? undefined
          : yield* InterlinkPeerScope.bounded(
              ask(target.context, target.service, { kind: "lookup", sessionID }).pipe(
                Effect.map((value): QueryObservation | undefined => value),
              ),
              peer.attemptDeadline + MARGIN,
              undefined,
              undefined,
            )
      if (observed?.type === "answer" && observed.answer.kind === "lookup") {
        const found = observed.answer.session
        if (found === null) return yield* new Refused({ message: words.noSession(sessionID, peerLabel) })
        peer.sessions.set(key, found)
        return found
      }
      if (observed?.type === "refused" && observed.decidedBy.component === "interlink")
        return yield* new Refused({ message: words.refused(peerLabel, observed.reason, observed.revisit) })
      // K-T-OBSERVATION-TEXT: K's words from the type; another component's text is not shown here.
      return yield* new Refused({ message: words.unanswered(peerLabel, InterlinkText.peer.observed(observed)) })
    })

    /** A start's project as the caller named it: a path, a project ID, else a name (B matches only the kind named). */
    const project = (value: string): ProjectSelector =>
      path.isAbsolute(value) || /[\\/]/.test(value)
        ? { kind: "directory", value }
        : /^[0-9a-f]{40}$/.test(value) || value === "global"
          ? { kind: "id", value }
          : { kind: "name", value }

    /** One new reach (K 3.1 steps 7-8), after the sender's rule and counts passed: the outbox write, its attempt. */
    const reach = Effect.fnUntraced(function* (sender: SenderRef, request: RemoteReach) {
      const port = peer.items
      if (port === undefined) return yield* new Refused({ message: InterlinkText.peer.reach("no-port") })
      let body: InterlinkPeerItems.Body
      if (request.kind === "task")
        body = { kind: "task", payload: { text: request.prompt, delivery: request.delivery ?? "queue" } }
      else if (request.kind === "message")
        body = {
          kind: "message",
          payload: { type: "plain", text: request.prompt, delivery: request.delivery ?? "steer" },
        }
      else {
        const start = request.start!
        const model = start.model === undefined ? undefined : parseModel(start.model)
        if (start.model !== undefined && model === undefined)
          return yield* new Refused({ message: InterlinkText.refusal.unavailableModel(start.model) })
        body = {
          kind: "start",
          payload: {
            targetProject: project(start.project),
            agentID: start.agent,
            ...(start.profile === undefined ? {} : { modelProfile: start.profile }),
            ...(model === undefined
              ? {}
              : {
                  model: {
                    providerID: model.providerID,
                    modelID: model.id,
                    ...(model.variant === undefined ? {} : { variant: model.variant }),
                  },
                }),
            text: request.prompt,
          },
        }
      }
      const target = request.target
      const enqueued = yield* dispatch.enqueue({
        kind: request.kind,
        caller: sender.sessionID,
        call: { message: sender.messageID, call: sender.callID },
        service: target.service,
        host: target.host,
        context: target.context,
        ...(target.session === undefined ? {} : { session: target.session }),
        body,
        attestation: yield* port.attest(sender.sessionID),
        identity: sender.identity,
        resources: request.resources,
      })
      if (enqueued.type === "refused")
        return yield* new Refused({
          message: InterlinkText.peer.reach(enqueued.why, InterlinkPeerScope.linkState(peer)),
        })
      if (enqueued.type === "existing") return describe(enqueued.row, undefined, true)
      return yield* firstAttempt(enqueued.row)
    })

    return { byCall, party, cite, attempt, cancel, address, lookup, reach }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
