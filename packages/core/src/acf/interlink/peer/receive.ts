export * as InterlinkPeerReceive from "./receive.js"

import { and, eq, sql } from "drizzle-orm"
import { Effect, Fiber, Option } from "effect"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "../../../agent.js"
import { SessionInboxTable, SessionMessageTable } from "../../../session/sql.js"
import type { SessionSchema } from "../../../session/schema.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import { InterlinkIdentity } from "../identity.js"
import type { InterlinkLimits } from "../limits.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkReads } from "../reads.js"
import type { InterlinkRows } from "../rows.js"
import type {
  AuthenticatedMember,
  Attempt,
  ContextID,
  Decider,
  Deferred,
  FinalRefusal,
  FrozenItem,
  InputFacts,
  Item,
  ReceiverObservation,
  ValidatedSnapshot,
} from "../network/contract.js"
import { InterlinkNetworkFormat } from "../network/format.js"
import { InterlinkPeerItems } from "./items.js"
import { InterlinkPeerReceipts } from "./receipts.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"

// ACF: CP-ocp-113 (K 3.2, 3.3, 6; CP-ocp-113 2.3, 4 item 12; slice 4). B's `receive`: one peer item from an
// authenticated member, decided once and answered from its receipt ever after. Only while K is `linked`; in any other
// state a typed retryable `deferred`, with nothing written (V4-H2). The steps run in K 3.2's order: validation,
// replay and joins, N's frozen-item check, the attempt's binding, the target and its gates outside every lock, then
// one decision transaction under the Stop ordering lock, holding N's validated snapshot through its commit (C20),
// then native admission through the guard, then the stored result's fill and its seal (K 2.8.6).

type SessionID = SessionSchema.ID
type ID = InterlinkSql.Row["id"]

const Rows = InterlinkPeerTables.PeerInterlinkTable
const Receipts = InterlinkPeerTables.ReceiptTable
const Scopes = InterlinkPeerTables.ScopeTable
const Out = InterlinkPeerTables.OutboxTable

/** The 4-second join and cold-load wait (K 3.2 step 5; L15), then `retryAfter` for the next attempt. */
const RETRY_LOADING_MS = 10_000

/** A frozen item, its receipt key and the member it came from. */
interface Incoming {
  readonly member: AuthenticatedMember
  readonly attempt: Attempt
  readonly frozen: FrozenItem
  readonly item: Item
}

/** What a decision transaction found at the fence: the scope's current epoch, or the answer to give instead. */
type Fenced =
  | { readonly type: "ok"; readonly epoch: number }
  | { readonly type: "stop"; readonly answer: ReceiverObservation }

/** A remote party's key in the pair map: its service and session (K 7.2 point 1). */
export const remoteParty = (service: string, sessionID: string) => `${service}/${sessionID}` as SessionID

export const make = (
  base: InterlinkBase.Part,
  rowPart: InterlinkRows.Part,
  readPart: InterlinkReads.Part,
  limits: InterlinkLimits.Limits,
) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const settings = base.settings.peer
    const state = base.state
    const now = base.now
    const atomically = base.atomically

    const own = () => (peer.fact.type === "active" ? peer.fact.own : undefined)
    const stamp = (ms: number) => peer.items!.stamp(ms)

    // ---- Answers, in K's own words (K 9; N's words never become K's sentences) ---------------------------------

    const decider = (extra?: Partial<Decider>): Decider => ({
      serviceID: own()?.serviceID ?? "",
      ...(own() === undefined ? {} : { hostID: own()!.hostID }),
      component: "interlink",
      ...extra,
    })
    const deferred = (observation: string, retryMs?: number) =>
      Effect.map(
        now,
        (at): Deferred => ({
          type: "deferred",
          observation,
          decidedBy: decider(),
          ...(retryMs === undefined || peer.items === undefined ? {} : { retryAfter: stamp(at + retryMs) }),
        }),
      )
    const refusal = (reason: string, revisit: string, extra?: Partial<Decider>): FinalRefusal => ({
      type: "refused",
      reason,
      decidedBy: decider(extra),
      revisit,
    })

    /** The server label this service's own refusals and notes name: its own label in N's view, else its ID. */
    const serverOf = (hostID: string, serviceID: string, context: string) =>
      peer.labels?.(hostID, serviceID, context as ContextID).server.value ?? serviceID

    /**
     * K 6.2: the sender's label, from N's formatter over N's verified label view (revision 8.2). Without that seam,
     * N's own unknown-device/unknown-server form; never a guess. Undefined when the parts are inconsistent.
     */
    const labelOf = (incoming: Incoming) => {
      const { member, item } = incoming
      if (item.kind === "warning") return undefined
      const unknown: InterlinkNetworkFormat.LabelFact = { value: null, source: "unknown", revision: null }
      try {
        return InterlinkNetworkFormat.formatPeer({
          hostID: member.hostID,
          serviceID: member.serviceID,
          sessionID: item.attestation.sessionID,
          contextID: member.contextID,
          identity: item.attestation,
          labelSnapshot: peer.labels?.(member.hostID, member.serviceID, member.contextID) ?? {
            device: unknown,
            server: unknown,
            contextAlias: member.contextID,
            ownContext: false,
          },
        }).display
      } catch {
        return undefined
      }
    }

    /** K 6.1: what B records of the remote sender, written once at admission. */
    const attestedOf = (incoming: Incoming, label: string): AcfOrigin.Attested => {
      const attestation = (incoming.item as Extract<Item, { attestation: { scope: "authorship" | "selection" } }>)
        .attestation
      return {
        service: incoming.member.serviceID,
        host: incoming.member.hostID,
        context: incoming.member.contextID,
        sessionID: attestation.sessionID,
        label,
        identity: {
          projectID: attestation.projectID,
          ...(attestation.projectLabel === undefined ? {} : { projectLabel: attestation.projectLabel }),
          ...(attestation.agentID === undefined ? {} : { agentID: attestation.agentID }),
          ...(attestation.profileAlias === undefined ? {} : { profileAlias: attestation.profileAlias }),
          ...(attestation.selectedModel === undefined ? {} : { selectedModel: attestation.selectedModel }),
          ...(attestation.servedModel === undefined ? {} : { servedModel: attestation.servedModel }),
          scope: attestation.scope,
        },
        sentAt: incoming.item.sentAt,
      }
    }

    // ---- Receipts: replay, seal and refusal (K 2.4, 2.8.6, 3.2 steps 2 and 10) ------------------------------------

    const receiptOf = (service: string, id: string) => InterlinkPeerReceipts.receiptOf(db, service, id)

    /**
     * The one sealing point (K 2.8.6, M8): whoever first publishes a stored result seals it with one conditional
     * update; the fill writes only an unsealed result. Returns the receipt as it then stands.
     */
    const seal = (service: string, id: string) =>
      atomically(
        Effect.gen(function* () {
          const at = yield* now
          yield* db
            .update(Receipts)
            .set({ result_sealed_at: at })
            .where(
              and(
                eq(Receipts.peer_service, service),
                eq(Receipts.id, id as ID),
                sql`${Receipts.result_sealed_at} IS NULL`,
              ),
            )
            .run()
            .pipe(Effect.orDie)
          return (yield* receiptOf(service, id))!
        }),
      )

    /** A stored final decision, sealed by its first exposure and answered whatever has changed since (I3). */
    const answerStored = Effect.fnUntraced(function* (receipt: InterlinkPeerReceipts.Receipt) {
      const sealed = receipt.decision === "accepted" ? yield* seal(receipt.peer_service, receipt.id) : receipt
      return { type: "decided", decision: InterlinkPeerReceipts.finalOf(sealed)! } as ReceiverObservation
    })

    /** Whether an item with this ID is already under another receipt's content: digest, kind or context (K 3.2). */
    const conflicts = (receipt: InterlinkPeerReceipts.Receipt, incoming: Incoming) =>
      receipt.context !== incoming.member.contextID ||
      (receipt.decision === "tombstone"
        ? receipt.kind !== incoming.item.kind && !(receipt.kind === "task" && incoming.item.kind === "start")
        : receipt.kind !== incoming.item.kind || receipt.digest !== incoming.frozen.digest)

    // ---- The fence (K 2.4a, 3.2 step 8) -------------------------------------------------------------------------

    /**
     * Inside a decision transaction, under the snapshot it holds: N's validity for the member's pair, the scope row
     * (inserted on first contact), and the operation's binding against the scope's current lifetime. An `ended`
     * relationship answers `ended`; `held`, a stale binding or a lifetime this boot has not taken up answer
     * `deferred`, with no receipt and no row; the end handler and revival are the scope lifecycle's (slice 6).
     */
    const fence = Effect.fnUntraced(function* (snapshot: ValidatedSnapshot, member: AuthenticatedMember) {
      const value = snapshot.value
      if (value.type === "ended") return { type: "stop", answer: value } satisfies Fenced as Fenced
      if (value.type === "held")
        return { type: "stop", answer: yield* deferred(InterlinkText.peer.held(member.contextID)) } as Fenced
      if (value.admission !== member.admission || value.ownAdmission !== member.ownAdmission)
        return { type: "stop", answer: yield* deferred(InterlinkText.peer.stale(member.contextID)) } as Fenced
      const scope = yield* InterlinkPeerScope.scopeOf(db, member.serviceID, member.contextID)
      if (scope === undefined) {
        yield* db
          .insert(Scopes)
          .values({
            peer_service: member.serviceID,
            context: member.contextID,
            admission: value.admission,
            own_admission: value.ownAdmission,
            epoch: 1,
            state: "valid",
            since: yield* now,
            swept: false,
          })
          .run()
          .pipe(Effect.orDie)
      } else if (
        scope.state !== "valid" ||
        scope.admission !== value.admission ||
        scope.own_admission !== value.ownAdmission
      )
        return { type: "stop", answer: yield* deferred(InterlinkText.peer.stale(member.contextID)) } as Fenced
      const epoch = scope?.epoch ?? 1
      yield* InterlinkPeerScope.sampled(peer, InterlinkPeerScope.scopeKey(member.serviceID, member.contextID), epoch)
      return { type: "ok", epoch } satisfies Fenced as Fenced
    })

    /** The link cut (V5-H2, V6-G2): after the last suspending read and before the first write, K must be `linked`. */
    const linked = () => peer.readiness === "linked"

    /**
     * A decision under N's snapshot, through `peerTx`: the fence first, then `body`. A busy read decides nothing.
     * Validity is N's seam; without it nothing is decided.
     */
    const decide = <A>(
      member: AuthenticatedMember,
      body: (epoch: number) => Effect.Effect<A | ReceiverObservation>,
    ): Effect.Effect<A | ReceiverObservation> =>
      Effect.gen(function* () {
        const validity = peer.validity
        if (validity === undefined) return yield* deferred(InterlinkText.peer.starting)
        const result = yield* InterlinkPeerScope.peerTx(
          atomically,
          validity(member.serviceID, member.contextID),
          (snapshot) =>
            Effect.gen(function* () {
              const fenced = yield* fence(snapshot, member)
              if (fenced.type === "stop") return fenced.answer as A | ReceiverObservation
              return yield* body(fenced.epoch)
            }),
        )
        if (typeof result === "object" && result !== null && "type" in result && result.type === "busy")
          return yield* deferred(InterlinkText.peer.busy)
        return result as A | ReceiverObservation
      })

    /**
     * A final refusal, recorded before it is answered (K 3.2: every refusal's receipt commits first). A concurrent
     * copy that lost the receipt key answers the winner's decision.
     */
    const refuse = (incoming: Incoming, answer: FinalRefusal) =>
      decide(incoming.member, (epoch) =>
        Effect.gen(function* () {
          if (!linked()) return yield* deferred(InterlinkText.peer.starting)
          yield* db
            .insert(Receipts)
            .values({
              peer_service: incoming.member.serviceID,
              id: incoming.item.id as ID,
              context: incoming.member.contextID,
              kind: incoming.item.kind,
              digest: incoming.frozen.digest,
              decision: "refused",
              reason: answer as unknown as Record<string, unknown>,
              epoch,
              time_created: yield* now,
              time_decided: yield* now,
            })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          const stored = (yield* receiptOf(incoming.member.serviceID, incoming.item.id))!
          return { type: "decided", decision: InterlinkPeerReceipts.finalOf(stored)! } as ReceiverObservation
        }),
      )

    /** K 3.2 step 8's collision pre-check: an Interlink row, an outbox row, a transcript message or an inbox entry. */
    const collides = Effect.fnUntraced(function* (id: string) {
      const key = id as ID
      const reads = [
        db.select({ id: Rows.id }).from(Rows).where(eq(Rows.id, key)).get(),
        db.select({ id: Out.id }).from(Out).where(eq(Out.id, key)).get(),
        db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, key))
          .get(),
        db.select({ id: SessionInboxTable.id }).from(SessionInboxTable).where(eq(SessionInboxTable.id, key)).get(),
      ]
      for (const read of reads) if ((yield* read.pipe(Effect.orDie)) !== undefined) return true
      return false
    })

    // ---- The cold-load wait and its counter (K 3.2 step 5; v0.9, F3 M6) --------------------------------------------

    /** Per context: remote-triggered loads running, and the distinct projects begun this hour. */
    const cold = new Map<string, { running: number; projects: Map<string, number> }>()
    const coldTake = (context: string, project: string, at: number) => {
      const entry = cold.get(context) ?? { running: 0, projects: new Map<string, number>() }
      cold.set(context, entry)
      for (const [name, since] of entry.projects) if (at - since >= 3_600_000) entry.projects.delete(name)
      if (entry.running >= settings.coldLoadsAtOnce) return false
      if (!entry.projects.has(project) && entry.projects.size >= settings.coldLoadsPerHour) return false
      entry.running += 1
      entry.projects.set(project, at)
      return true
    }
    const coldDone = (context: string) =>
      Effect.sync(() => {
        const entry = cold.get(context)
        if (entry !== undefined && entry.running > 0) entry.running -= 1
      })

    /**
     * The target's identity, read in its own Location. A cold Location is loaded in the service's scope and waited
     * for up to 4 seconds; past that, or at the counter's cap, `deferred`, and the load goes on for the next attempt.
     * `query` never comes here: only new reach may start a load.
     */
    const identified = Effect.fnUntraced(function* (session: SessionSchema.Info, context: string) {
      const read = readPart
        .identify(session)
        .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined)))
      if (yield* readPart.loaded(session)) return { type: "read", read: yield* read } as const
      const project = session.location.directory
      if (!coldTake(context, project, yield* now))
        return { type: "defer", answer: yield* deferred(InterlinkText.peer.loadsBusy, RETRY_LOADING_MS) } as const
      const fiber = yield* read.pipe(
        Effect.ensuring(coldDone(context)),
        Effect.forkIn(base.scope, { startImmediately: true }),
      )
      const done = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(settings.coldLoadWaitMs))
      if (Option.isNone(done))
        return {
          type: "defer",
          answer: yield* deferred(InterlinkText.peer.loading(project), RETRY_LOADING_MS),
        } as const
      return { type: "read", read: done.value } as const
    })

    /**
     * K 3.2 step 6 with C1: the item's resources against B's own reading now, after resolving the item's agent ID
     * through B's own `Agent.select` in the target's Location. The bare ID always; the `#alias` only when the item
     * names one, against the session's actual selection.
     */
    const authorized = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      resources: readonly string[],
      agentID: string,
      profile: AcfAgentIdentity.Profile,
    ) {
      const bare = resources.find((resource) => !resource.includes("#"))
      const named = resources.find((resource) => resource.includes("#"))
      if (bare === undefined || resources.length > 2) return false
      const resolved = yield* readPart
        .located(session, () =>
          Effect.gen(function* () {
            const agents = yield* Agent.Service
            return (yield* agents.select(Agent.ID.make(bare))).info?.id as string | undefined
          }),
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined)))
      if (resolved !== agentID) return false
      if (named === undefined) return true
      return profile.state === "known" && named === InterlinkIdentity.resources(agentID, profile)[1]
    })

    // ---- Validation (K 3.2 step 1) ------------------------------------------------------------------------------

    /**
     * The attempt's framing, the IDs' native shapes and K 3.2 step 1's local-host predicate, before any read of
     * B's records. `host:<H>` only when H is this host, the member's host, and N's same-host provider authenticated it
     * (`local-1a-v1`, which only N-06 constructs after loopback and own-registry authentication). 1a has no network
     * contexts, so any other context is unsupported by this build.
     */
    const framing = (incoming: Incoming, self: { readonly serviceID: string; readonly hostID: string }) => {
      const { member, attempt, frozen, item } = incoming
      if (
        attempt.itemID !== item.id ||
        attempt.digest !== frozen.digest ||
        attempt.context !== member.contextID ||
        item.context !== member.contextID ||
        attempt.originServiceID !== member.serviceID ||
        item.from.serviceID !== member.serviceID ||
        item.from.hostID !== member.hostID ||
        attempt.destinationServiceID !== self.serviceID ||
        item.to.serviceID !== self.serviceID
      )
        return "malformed" as const
      if (!InterlinkNetworkFormat.isItemID(item.id)) return "malformed" as const
      if (!member.contextID.startsWith("host:")) return "unsupported" as const
      const host = member.contextID.slice("host:".length)
      if (host !== self.hostID || host !== member.hostID || member.profile !== "local-1a-v1")
        return "other-host" as const
      return "ok" as const
    }

    // ---- New reach: a task, or a plain message, to an existing session (K 3.2, 3.3) --------------------------------

    /** The facts stored at commit (K 3.2 step 10): input pending, `started` not recorded, the activity sampled. */
    const committed = (facts: InputFacts, kind: "task" | "message"): Record<string, unknown> =>
      kind === "task"
        ? { ...facts, started: null, inputState: "pending", kind: "task-input", taskState: { state: "open" } }
        : { ...facts, started: null, inputState: "pending", kind: "message-input" }

    /**
     * After admission: the admission facts filled once into an unsealed result, then sealed by this first answer
     * (K 3.2 step 10, K 2.8.6). A crash between the commit and the fill leaves the commit-time facts for good.
     */
    const fillAndAnswer = Effect.fnUntraced(function* (
      service: string,
      id: ID,
      recipient: SessionID,
      kind: "task" | "message",
      started: boolean,
    ) {
      const facts = yield* peer.items!.describe(recipient)
      const current = yield* rowPart.row(id)
      const inputState = (current?.admitted ?? "pending") as InputFacts["inputState"]
      const filled =
        kind === "task"
          ? {
              ...facts,
              started,
              inputState,
              kind: "task-input",
              taskState: InterlinkPeerItems.taskState(
                current ?? { state: "open", reason: null, time_closed: null },
                stamp,
              ),
            }
          : { ...facts, started, inputState, kind: "message-input" }
      yield* atomically(
        db
          .update(Receipts)
          .set({ result: filled })
          .where(
            and(
              eq(Receipts.peer_service, service),
              eq(Receipts.id, id),
              eq(Receipts.decision, "accepted"),
              sql`${Receipts.result_sealed_at} IS NULL`,
            ),
          )
          .run()
          .pipe(Effect.orDie),
      )
      return yield* answerStored((yield* receiptOf(service, id))!)
    })

    /** The pair after a newly won decision commits (K 7.2): a carried reset first, then the counted item once. */
    const observePair = (incoming: Incoming, recipient: SessionID, at: number) => {
      const item = incoming.item
      if (item.kind === "warning") return
      const remote = remoteParty(incoming.member.serviceID, item.attestation.sessionID)
      if (item.pairReset !== undefined) {
        const reset = Date.parse(item.pairReset)
        if (Number.isFinite(reset)) limits.resetPair(recipient, remote, incoming.member.serviceID, reset)
      }
      if (item.kind === "task" || item.kind === "message")
        limits.observe(recipient, remote, {
          id: item.id,
          kind: item.kind,
          from: remote,
          at,
          first: InterlinkText.firstLine(item.kind === "task" ? item.payload.text : item.payload.text),
        })
    }

    /**
     * One inbound task or message row and its accepted receipt, in the decision transaction: the collision check, the
     * link cut after the last read, the row with K's origin, the receipt with the commit-time facts, and a follow-up
     * counted once (SH-02). Returns the committed epoch, or the answer to give instead.
     */
    const commitInput = (
      incoming: Incoming,
      input: {
        readonly recipient: SessionID
        readonly kind: "task" | "message"
        readonly task?: ID
        readonly payload: InterlinkSql.Payload
        readonly facts: InputFacts
        readonly followup?: ID
      },
    ) =>
      decide(incoming.member, (epoch) =>
        Effect.gen(function* () {
          const { member, item } = incoming
          if (yield* collides(item.id)) return "collision" as const
          // The link cut after the last suspending read (V6-G2): a pass authorizes this commit.
          yield* InterlinkPeerScope.cut(peer, "k.decision.before-gate")
          if (!linked()) return yield* deferred(InterlinkText.peer.starting)
          const at = yield* now
          yield* db
            .insert(Rows)
            .values({
              id: item.id as ID,
              schema_version: InterlinkSql.SCHEMA_VERSION,
              kind: input.kind,
              task: input.kind === "task" ? null : (input.task ?? null),
              sender_session: null,
              recipient_session: input.recipient,
              created: false,
              payload: input.payload,
              admitted: "pending",
              state: input.kind === "task" ? "open" : null,
              followups: 0,
              time_created: at,
              peer_service: member.serviceID,
              peer_host: member.hostID,
              peer_context: member.contextID,
              peer_session: (item as Extract<Item, { kind: "task" | "message" }>).attestation.sessionID,
              peer_sent_at: Date.parse(item.sentAt) || null,
              peer_epoch: epoch,
            })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(Receipts)
            .values({
              peer_service: member.serviceID,
              id: item.id as ID,
              context: member.contextID,
              kind: item.kind,
              digest: incoming.frozen.digest,
              decision: "accepted",
              result: committed(input.facts, input.kind),
              row_id: item.id as ID,
              epoch,
              time_created: at,
              time_decided: at,
            })
            .run()
            .pipe(Effect.orDie)
          if (input.followup !== undefined)
            yield* db
              .update(Rows)
              .set({ followups: sql`${Rows.followups} + 1` })
              .where(and(eq(Rows.id, input.followup), eq(Rows.state, "open")))
              .run()
              .pipe(Effect.orDie)
          return { type: "committed", at } as const
        }),
      )

    /** A collision found inside the decision transaction: refused "conflicting item ID", with its receipt (C1 cond. 1). */
    const collided = (incoming: Incoming) =>
      refuse(incoming, refusal(InterlinkText.peer.conflicting(incoming.item.id), InterlinkText.peer.conflictingRevisit))

    const newReach = Effect.fnUntraced(function* (incoming: Incoming, label: string) {
      const { member, item } = incoming
      const kind = item.kind as "task" | "message"
      const to = item.to.sessionID
      const missing = () =>
        refuse(
          incoming,
          refusal(
            InterlinkText.peer.nonexistent(to ?? "(none)", member.contextID),
            InterlinkText.peer.nonexistentRevisit,
          ),
        )
      if (to === undefined || !InterlinkNetworkFormat.isSessionID(to)) return yield* missing()
      const session = yield* base.store.get(to as SessionID)
      // Step 3: exposure is the constant "all" in 1a; a session that does not exist gets the one wording.
      if (session === undefined) return yield* missing()
      if (session.parentID !== undefined)
        return yield* refuse(incoming, refusal(InterlinkText.peer.notTopLevel(to), InterlinkText.peer.revisitNew))
      // Steps 4-5, outside every lock: the target's own Location, loaded within the wait or deferred.
      const read = yield* identified(session, member.contextID)
      if (read.type === "defer") return read.answer
      if (read.read === undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.nonexistent(to, member.contextID), InterlinkText.peer.nonexistentRevisit),
        )
      if (!read.read.on)
        return yield* refuse(incoming, refusal(InterlinkText.peer.off(to), InterlinkText.peer.offRevisit))
      // An unresolved agent is refused, never authorized as the empty resource (K 3.2 step 4).
      const agentID = read.read.missing ? undefined : (read.read.identity.agentID ?? session.agent)
      if (agentID === undefined || agentID === "")
        return yield* refuse(incoming, refusal(InterlinkText.peer.noAgent(to), InterlinkText.peer.defaultRevisit))
      if (
        kind === "task" &&
        !(yield* readPart.reachable(session).pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(false))))
      )
        return yield* refuse(incoming, refusal(InterlinkText.peer.noReturnTool(to), InterlinkText.peer.revisitNew))
      const profile = read.read.identity.profile
      if (profile.state === "unknown")
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.profileUnknown(to), InterlinkText.peer.defaultRevisit),
        )
      // Step 6: the authorization match, after B's own pointer resolution (C1).
      if (!(yield* authorized(session, item.resources, agentID, profile)))
        return yield* refuse(incoming, refusal(InterlinkText.peer.changed, InterlinkText.peer.changedRevisit))
      // Step 7: no pair refusal at B (L4); B observes after the commit.
      const facts = yield* peer.items!.describe(session.id)
      const at = yield* now
      // A task's and a plain message's bodies are both text with its delivery.
      const body = item.payload as { readonly text: string; readonly delivery: "queue" | "steer" }
      const payload = rowPart.peerPayload({
        kind,
        attested: attestedOf(incoming, label),
        task: kind === "task" ? (item.id as ID) : undefined,
        prompt: body.text,
        delivery: body.delivery,
        at,
        sentAt: Date.parse(item.sentAt) || undefined,
        server: serverOf(member.hostID, member.serviceID, member.contextID),
      })
      // Step 8, under the Stop ordering lock: a task to a session under a stop intent stays a refusal.
      const decided = yield* state.ordering.withLock(
        Effect.gen(function* () {
          if (kind === "task" && (yield* state.ordering.stopped(session.id))) return { type: "stopping" } as const
          const committed = yield* commitInput(incoming, { recipient: session.id, kind, payload, facts })
          if (committed === "collision" || !("type" in committed) || committed.type !== "committed")
            return { type: "answer", answer: committed } as const
          // Step 9: native admission through the guard, still under the lock.
          const started = new Set<SessionID>()
          yield* Effect.uninterruptible(rowPart.admitInGate(session.id, item.id as ID, undefined, started))
          return { type: "admitted", at: committed.at, started: started.has(session.id) } as const
        }),
      )
      if (decided.type === "stopping")
        return yield* refuse(incoming, refusal(InterlinkText.peer.stopping, InterlinkText.peer.defaultRevisit))
      if (decided.type === "answer")
        return decided.answer === "collision" ? yield* collided(incoming) : (decided.answer as ReceiverObservation)
      observePair(incoming, session.id, decided.at)
      return yield* fillAndAnswer(member.serviceID, item.id as ID, session.id, kind, decided.started)
    })

    /**
     * A caller's message citing its own task held here (K 3.3): a settlement of that relationship, authorized by the
     * task, not by a rule; no exposure check. In 1a exposure is "all", so no citing window applies (N1 item 11). The
     * cited task must be this peer's task, in this context, from this session.
     */
    const callerCitation = Effect.fnUntraced(function* (incoming: Incoming, label: string) {
      const { member, item } = incoming
      const payload = (item as Extract<Item, { kind: "message" }>).payload as Extract<
        Extract<Item, { kind: "message" }>["payload"],
        { type: "caller-citation" }
      >
      const task = yield* db
        .select()
        .from(Rows)
        .where(eq(Rows.id, payload.taskID as ID))
        .get()
        .pipe(Effect.orDie)
      const attested = (item as Extract<Item, { kind: "message" }>).attestation.sessionID
      if (
        task === undefined ||
        task.kind !== "task" ||
        task.sender_session !== null ||
        task.peer_service !== member.serviceID ||
        task.peer_context !== member.contextID ||
        task.peer_session !== attested
      )
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.notParty(payload.taskID), InterlinkText.peer.revisitNew),
        )
      const holder = yield* base.store.get(task.recipient_session)
      if (holder === undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.holderGone(payload.taskID), InterlinkText.peer.revisitNew),
        )
      const facts = yield* peer.items!.describe(holder.id)
      const at = yield* now
      const rowPayload = rowPart.peerPayload({
        kind: "message",
        attested: attestedOf(incoming, label),
        task: task.id,
        prompt: payload.text,
        delivery: payload.delivery,
        at,
        sentAt: Date.parse(item.sentAt) || undefined,
        server: serverOf(member.hostID, member.serviceID, member.contextID),
      })
      const decided = yield* state.ordering.withLock(
        Effect.gen(function* () {
          const committed = yield* commitInput(incoming, {
            recipient: holder.id,
            kind: "message",
            task: task.id,
            payload: rowPayload,
            facts,
            followup: task.id,
          })
          if (committed === "collision" || !("type" in committed) || committed.type !== "committed")
            return { type: "answer", answer: committed } as const
          const started = new Set<SessionID>()
          yield* Effect.uninterruptible(rowPart.admitInGate(holder.id, item.id as ID, undefined, started))
          return { type: "admitted", at: committed.at, started: started.has(holder.id) } as const
        }),
      )
      if (decided.type === "answer")
        return decided.answer === "collision" ? yield* collided(incoming) : (decided.answer as ReceiverObservation)
      observePair(incoming, holder.id, decided.at)
      return yield* fillAndAnswer(member.serviceID, item.id as ID, holder.id, "message", decided.started)
    })

    // ---- `receive` (K 3.2) --------------------------------------------------------------------------------------

    /**
     * One peer item, decided once. Answered from its receipt ever after; a stale attempt, a busy store, a cold
     * project, a hold, a link not yet open each answer `deferred` with nothing written.
     */
    const receive = Effect.fn("AcfInterlink.peer.receive")(function* (
      member: AuthenticatedMember,
      attempt: Attempt,
      frozen: FrozenItem,
    ) {
      const self = own()
      if (!linked() || self === undefined || peer.items === undefined)
        return yield* deferred(InterlinkText.peer.starting)
      const incoming: Incoming = { member, attempt, frozen, item: frozen.item }
      const item = frozen.item
      // Step 1: the framing and the local-host predicate. A mismatched attempt is N's defect, never recorded.
      const framed = framing(incoming, self)
      if (framed === "malformed")
        return {
          type: "decided",
          decision: refusal(InterlinkText.peer.unsupported("malformed"), InterlinkText.peer.unsupportedRevisit),
        } as ReceiverObservation
      // Step 2: replay and joins come before every other check.
      const stored = yield* receiptOf(member.serviceID, item.id)
      if (stored !== undefined) {
        if (conflicts(stored, incoming))
          return {
            type: "decided",
            decision: refusal(InterlinkText.peer.conflicting(item.id), InterlinkText.peer.conflictingRevisit),
          } as ReceiverObservation
        if (stored.decision !== "pending") return yield* answerStored(stored)
        return yield* joinPending(incoming, stored)
      }
      // N's check of the frozen item: after replay, before any new effect (N-01 `verifyFrozen`).
      const verified = InterlinkPeerItems.verify(frozen)
      if (verified === "malformed")
        return {
          type: "decided",
          decision: refusal(InterlinkText.peer.unsupported("malformed"), InterlinkText.peer.unsupportedRevisit),
        } as ReceiverObservation
      if (verified === "too-large")
        return yield* refuse(incoming, refusal(InterlinkText.peer.tooLarge, InterlinkText.peer.revisitNew))
      // The attempt's binding (F3 H1): stale → `deferred`, no receipt, no row, no count; the end handler not run.
      if (attempt.binding.origin !== member.admission || attempt.binding.destination !== member.ownAdmission)
        return yield* deferred(InterlinkText.peer.stale(member.contextID))
      if (framed === "unsupported")
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.unsupported(member.contextID), InterlinkText.peer.unsupportedRevisit),
        )
      if (framed === "other-host")
        return yield* refuse(incoming, refusal(InterlinkText.peer.otherHost, InterlinkText.peer.defaultRevisit))
      if (item.kind === "warning")
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.unsupported("warning"), InterlinkText.peer.unsupportedRevisit),
        )
      const label = labelOf(incoming)
      if (label === undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.unsupported("inconsistent"), InterlinkText.peer.unsupportedRevisit),
        )
      // K's content rules over the decoded item (N 16.2.3).
      const broken = InterlinkPeerItems.check(item)
      if (broken !== undefined) return yield* refuse(incoming, refusal(broken, InterlinkText.peer.unsupportedRevisit))
      if (item.kind === "task" || (item.kind === "message" && item.payload.type === "plain"))
        return yield* newReach(incoming, label)
      if (item.kind === "message" && item.payload.type === "caller-citation")
        return yield* callerCitation(incoming, label)
      return yield* others(incoming, label)
    })

    /** A `pending` receipt: a start under preparation or a cancel being carried out (slice 4 b). */
    const joinPending = (incoming: Incoming, _stored: InterlinkPeerReceipts.Receipt) =>
      deferred(InterlinkText.peer.starting) as Effect.Effect<ReceiverObservation>

    /** Starts, cancels, and returns, notices and holder citations at A (slice 4 b, c). */
    const others = (incoming: Incoming, _label: string) =>
      refuse(
        incoming,
        refusal(InterlinkText.peer.unsupported(incoming.item.kind), InterlinkText.peer.unsupportedRevisit),
      )

    return { receive, decide, refuse, answerStored, seal, attestedOf, labelOf, deferred, refusal, linked, collides }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
