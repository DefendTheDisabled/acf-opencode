export * as InterlinkPeerReceive from "./receive.js"

import { and, eq, sql } from "drizzle-orm"
import { Cause, Effect, Fiber, Option } from "effect"
import path from "path"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "../../../agent.js"
import { ProfileAgent } from "../../profiles/agent.js"
import { Location } from "../../../location.js"
import { Model } from "../../../model.js"
import { AbsolutePath } from "../../../schema.js"
import { SessionInboxTable, SessionMessageTable } from "../../../session/sql.js"
import { SessionSchema } from "../../../session/schema.js"
import { InterlinkSql } from "../tables.js"
import { InterlinkText } from "../text.js"
import { InterlinkIdentity } from "../identity.js"
import type { InterlinkLimits } from "../limits.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkReads } from "../reads.js"
import type { InterlinkRows } from "../rows.js"
import type { InterlinkSend } from "../send.js"
import type {
  AuthenticatedMember,
  Attempt,
  CancelResult,
  ClosedTaskState,
  ContextID,
  Decider,
  Deferred,
  FinalRefusal,
  FrozenItem,
  InputFacts,
  Item,
  ReceiverObservation,
  TombstoneDecision,
  ValidatedSnapshot,
} from "../network/contract.js"
import { InterlinkNetworkFormat } from "../network/format.js"
import { InterlinkPeerItems } from "./items.js"
import { InterlinkPeerMerge } from "./merge.js"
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
type PeerRow = InterlinkPeerTables.PeerRow
type Receipt = InterlinkPeerReceipts.Receipt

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
  sendPart: InterlinkSend.Part,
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
          peer,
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
          const stored = yield* writeRefusal(incoming, answer, epoch)
          return { type: "decided", decision: InterlinkPeerReceipts.finalOf(stored)! } as ReceiverObservation
        }),
      )

    /** The refusal's receipt, inside a decision transaction its caller holds; returns the receipt as it then stands. */
    const writeRefusal = Effect.fnUntraced(function* (incoming: Incoming, answer: FinalRefusal, epoch: number) {
      const at = yield* now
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
          time_created: at,
          time_decided: at,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      return (yield* receiptOf(incoming.member.serviceID, incoming.item.id))!
    })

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
     * A read in a Location that new reach needs. A cold Location is loaded in the service's scope and waited for up
     * to 4 seconds; past that, or at the counter's cap, `deferred`, and the load goes on for the next attempt. `query`
     * never comes here: only new reach may start a load. (`loaded` reads only the session's Location.)
     */
    const coldWait = <A>(where: Location.Ref, context: string, read: Effect.Effect<A>) =>
      Effect.gen(function* () {
        if (yield* readPart.loaded({ location: where } as SessionSchema.Info))
          return { type: "read", read: yield* read } as const
        const project = where.directory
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
     * A read of the target's roles in B's own configuration. `Agent.select`'s generation check throws on an
     * incompatible role configuration (a defect). That is B's own condition, not a decision on the item: the caller
     * answers it retryably, with no receipt and no row, so a fix to the configuration lets the item through (the
     * lead's decision on the co-owner's C1 note). Never a final refusal.
     */
    const roles = <A>(read: Effect.Effect<A>) =>
      read.pipe(
        Effect.map((value) => ({ type: "ok", value }) as const),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Interlink could not read a peer item's target roles").pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                // The answer names the configuration only when the generation check is what failed; any other cause
                // stays in the log, never asserted to the peer.
                Effect.as({
                  type: "broken",
                  configuration: Cause.squash(cause) instanceof ProfileAgent.ConfigurationError,
                } as const),
              ),
        ),
      )
    const rolesBroken = (target: string, broken: { readonly configuration: boolean }) =>
      deferred(InterlinkText.peer.roles(target, broken.configuration), RETRY_LOADING_MS)

    /** The target's identity, read in its own Location, within the cold-load wait. */
    const identified = (session: SessionSchema.Info, context: string) =>
      coldWait(
        session.location,
        context,
        roles(
          readPart.identify(session).pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined))),
        ),
      )

    /**
     * K 3.2 step 6 with C1: the item's resources against B's own reading now, after resolving the item's agent ID
     * through B's own `Agent.select` in the target's Location. Exactly one bare ID, compared always; at most one
     * `#alias`, compared only when the item names one, against the session's actual selection. Any other shape
     * refuses ("any other difference refuses").
     */
    const authorized = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      resources: readonly string[],
      agentID: string,
      profile: AcfAgentIdentity.Profile,
    ) {
      const bares = resources.filter((resource) => !resource.includes("#"))
      const names = resources.filter((resource) => resource.includes("#"))
      if (bares.length !== 1 || names.length > 1) return false
      const bare = bares[0]
      const named = names[0]
      const resolved = yield* roles(
        readPart
          .located(session, () =>
            Effect.gen(function* () {
              const agents = yield* Agent.Service
              return (yield* agents.select(Agent.ID.make(bare))).info?.id as string | undefined
            }),
          )
          .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined))),
      )
      if (resolved.type === "broken") return resolved
      if (resolved.value !== agentID) return false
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
      // A start is its new pair's first exchange, counted as a task (native start, §2.13).
      if (item.kind === "task" || item.kind === "message" || item.kind === "start")
        limits.observe(recipient, remote, {
          id: item.id,
          kind: item.kind === "start" ? "task" : item.kind,
          from: remote,
          at,
          first: InterlinkText.firstLine(item.payload.text),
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
      if (read.read.type === "broken") return yield* rolesBroken(to, read.read)
      const found = read.read.value
      if (found === undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.nonexistent(to, member.contextID), InterlinkText.peer.nonexistentRevisit),
        )
      if (!found.on) return yield* refuse(incoming, refusal(InterlinkText.peer.off(to), InterlinkText.peer.offRevisit))
      // An unresolved agent is refused, never authorized as the empty resource (K 3.2 step 4).
      const agentID = found.missing ? undefined : (found.identity.agentID ?? session.agent)
      if (agentID === undefined || agentID === "")
        return yield* refuse(incoming, refusal(InterlinkText.peer.noAgent(to), InterlinkText.peer.defaultRevisit))
      if (kind === "task") {
        const reachable = yield* roles(
          readPart.reachable(session).pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(false))),
        )
        if (reachable.type === "broken") return yield* rolesBroken(to, reachable)
        if (!reachable.value)
          return yield* refuse(incoming, refusal(InterlinkText.peer.noReturnTool(to), InterlinkText.peer.revisitNew))
      }
      const profile = found.identity.profile
      if (profile.state === "unknown")
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.profileUnknown(to), InterlinkText.peer.defaultRevisit),
        )
      // Step 6: the authorization match, after B's own pointer resolution (C1).
      const match = yield* authorized(session, item.resources, agentID, profile)
      if (typeof match === "object") return yield* rolesBroken(to, match)
      if (!match) return yield* refuse(incoming, refusal(InterlinkText.peer.changed, InterlinkText.peer.changedRevisit))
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
      if (item.kind === "start") return yield* remoteStart(incoming, label)
      if (item.kind === "cancel") return yield* cancelAt(incoming)
      // At A: a return, a notice or the holder's citing message about one of this service's own items.
      return yield* atCaller(incoming, label)
    })

    // ---- Reservations and joins (K 3.2 step 2, 3.4 steps 1, 7-8, 3.6 steps 2-4; 7-H1, 7-M2) ----------------------

    /** A non-final answer from an existing reservation (7-H1): the caller treats the item as possibly admitted. */
    const reserved = (observation: string) =>
      Effect.map(
        now,
        (at): ReceiverObservation => ({
          type: "reserved",
          observation,
          decidedBy: decider(),
          ...(peer.items === undefined ? {} : { retryAfter: stamp(at + RETRY_LOADING_MS) }),
        }),
      )

    /** A reservation's own lifetime (7-M2): its row's epoch against the scope, read outside every transaction. */
    const lifetimeOf = Effect.fnUntraced(function* (row: PeerRow) {
      if (row.peer_service === null || row.peer_context === null) return "current" as const
      const scope = yield* InterlinkPeerScope.scopeOf(db, row.peer_service, row.peer_context)
      if (scope === undefined) return "current" as const
      if (scope.state === "ended" || (row.peer_epoch ?? scope.epoch) < scope.epoch) return "ended" as const
      if (scope.state === "held") return "held" as const
      return "current" as const
    })

    /**
     * A join on an ended reservation answers `ended` with N's own evidence, read through `peerTx` (its only
     * acquirer). Without that evidence, `reserved`: the end's sweep settles the receipt, and the next copy gets it.
     */
    const endedJoin = Effect.fnUntraced(function* (member: AuthenticatedMember, observation: string) {
      const validity = peer.validity
      if (validity !== undefined) {
        const value = yield* InterlinkPeerScope.peerTx(
          atomically,
          validity(member.serviceID, member.contextID),
          (snapshot) => Effect.succeed(snapshot.value),
          peer,
        )
        if (value.type === "ended") return value as ReceiverObservation
      }
      return yield* reserved(observation)
    })

    /**
     * A start's settlement from its row's facts (K 3.4 step 8), by the one conditional update every settler shares
     * (C21's settler, here as the normal one). The started session's facts are read before the transaction; the
     * input's state and whether this preparation woke the session are the row's and the preparation's own. An
     * accepted start whose task already closed while `pending` gets its close report now, when writable (RK10).
     */
    const settleStart = Effect.fnUntraced(function* (service: string, id: ID, started: boolean | null) {
      const before = yield* sendPart.outbox.peerRow(id)
      if (before === undefined) return yield* receiptOf(service, id)
      const facts =
        before.created_at === null || peer.items === undefined
          ? undefined
          : yield* peer.items.describe(before.recipient_session)
      const at = yield* now
      const settled = yield* atomically(
        Effect.gen(function* () {
          const row = yield* sendPart.outbox.peerRow(id)
          if (row === undefined) return yield* receiptOf(service, id)
          return yield* sendPart.outbox.holderSettle(
            row,
            at,
            facts === undefined
              ? undefined
              : { ...facts, started, inputState: row.admitted as InputFacts["inputState"] },
          )
        }),
      )
      if (settled?.decision === "accepted") yield* sendPart.outbox.writeReport(id)
      return settled
    })

    /**
     * K 3.4 steps 7-8: prepare through `finishFirst` (its single flight, with the finisher guard inside `finishOnce`),
     * then settle from the row's facts, both in the service's scope, so a preparation that outlives the wait still
     * settles. The answer waits up to the cold-load wait: still `pending` → `reserved` ("being prepared"); settled →
     * the stored decision, sealed by this answer.
     */
    const prepareAndSettle = Effect.fnUntraced(function* (service: string, row: PeerRow) {
      const started = new Set<SessionID>()
      const fiber = yield* sendPart
        .finishFirst(row, undefined, started)
        .pipe(
          Effect.andThen(Effect.suspend(() => settleStart(service, row.id, started.has(row.recipient_session)))),
          Effect.forkIn(base.scope, { startImmediately: true }),
        )
      const done = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(settings.coldLoadWaitMs))
      const settled = Option.getOrUndefined(done)
      if (settled === undefined || settled.decision === "pending") return yield* reserved(InterlinkText.peer.preparing)
      return yield* answerStored(settled)
    })

    /**
     * A `pending` receipt met by a copy (K 3.2 step 2): no policy check runs, and nothing new is decided. The
     * reservation's own lifetime answers: current → carried on (the start prepared and settled; the cancel's shared
     * entry re-run from its frozen input, then settled); `held` → `reserved`; ended or older → `ended`.
     */
    const joinPending = Effect.fnUntraced(function* (incoming: Incoming, stored: Receipt) {
      const targetID = (stored.kind === "cancel" ? stored.target : stored.row_id) ?? (stored.id as ID)
      const observation = stored.kind === "cancel" ? InterlinkText.peer.cancelling : InterlinkText.peer.preparing
      const row = yield* sendPart.outbox.peerRow(targetID)
      if (row === undefined) return yield* reserved(observation)
      const life = yield* lifetimeOf(row)
      if (life === "ended") return yield* endedJoin(incoming.member, observation)
      if (life === "held") return yield* reserved(InterlinkText.peer.waiting(incoming.member.contextID))
      if (stored.kind === "cancel") return yield* carryOut(stored.peer_service, stored.id, targetID)
      return yield* prepareAndSettle(stored.peer_service, row)
    })

    /**
     * The worker's re-drive of a `pending` receipt once its scope is verified (K 2.8.8; slice 5): a current
     * reservation is carried on as a join would carry it, in the service's scope, without waiting for it; a held or
     * ended one is left to its scope's own transitions. Returns whether it was carried on.
     */
    const resumePending = Effect.fnUntraced(function* (stored: Receipt) {
      if (stored.decision !== "pending") return false
      const targetID = (stored.kind === "cancel" ? stored.target : stored.row_id) ?? (stored.id as ID)
      const row = yield* sendPart.outbox.peerRow(targetID)
      if (row === undefined || (yield* lifetimeOf(row)) !== "current") return false
      const work: Effect.Effect<void> =
        stored.kind === "cancel"
          ? Effect.asVoid(carryOut(stored.peer_service, stored.id, targetID))
          : Effect.asVoid(
              sendPart
                .finishFirst(row)
                .pipe(Effect.andThen(Effect.suspend(() => settleStart(stored.peer_service, row.id, null)))),
            )
      yield* work.pipe(Effect.forkIn(base.scope, { startImmediately: true }))
      return true
    })

    // ---- A remote new-session start (K 3.4) -----------------------------------------------------------------------

    /**
     * B resolves the project and the agent, and checks the profile, as native `startSession` does (`il/plugin.ts`
     * `startSession` 1 and 3), in the project's own Location within the cold-load wait. It keeps native's ownership
     * preflight and does not apply A's `external_directory` rule, which governs A's own files. A profiled agent with
     * no alias named, or an unknown one, is refused with the typed list (F3 M7). B chooses the session ID, reserves the
     * start (row and `pending` receipt) in one decision transaction, prepares it, and settles from facts.
     */
    const remoteStart = Effect.fnUntraced(function* (incoming: Incoming, label: string) {
      const { member, item } = incoming
      const start = item as Extract<Item, { kind: "start" }>
      const body = start.payload
      const target = body.targetProject.value
      const missing = () =>
        refuse(
          incoming,
          refusal(InterlinkText.peer.noProject(target, member.contextID), InterlinkText.peer.nonexistentRevisit),
        )
      // Step 2: B's project table, by the kind A named, with B's case folding.
      const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
      const matches = (yield* base.projectService.list()).flatMap((project) => {
        if (body.targetProject.kind === "id")
          return project.id === target ? [{ project, directory: project.canonical }] : []
        if (body.targetProject.kind === "name")
          return project.name === target ? [{ project, directory: project.canonical }] : []
        const directory = [project.canonical, ...project.sandboxes].find(
          (item) => fold(path.resolve(item)) === fold(path.resolve(target)),
        )
        return directory === undefined ? [] : [{ project, directory }]
      })
      if (matches.length === 0) return yield* missing()
      if (matches.length > 1)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.manyProjects(target), InterlinkText.peer.manyProjectsRevisit),
        )
      const match = matches[0]
      const projectName = match.project.name ?? match.project.id
      if ((yield* readPart.preflight(match.directory)) !== match.project.id)
        return yield* refuse(incoming, refusal(InterlinkText.peer.ownership(target), InterlinkText.peer.defaultRevisit))
      // Step 3: the agent and its profiles in the project's Location, loaded within the wait or deferred.
      const where = Location.Ref.make({ directory: AbsolutePath.make(path.resolve(match.directory)) })
      const raw =
        body.model === undefined
          ? undefined
          : `${body.model.providerID}/${body.model.modelID}${body.model.variant === undefined ? "" : `#${body.model.variant}`}`
      const read = yield* coldWait(
        where,
        member.contextID,
        roles(
          readPart
            .catalog(where, Agent.ID.make(body.agentID), body.modelProfile, raw)
            .pipe(Effect.catchTag("AcfInterlink.Refused", () => Effect.succeed(undefined))),
        ),
      )
      if (read.type === "defer") return read.answer
      if (read.read.type === "broken") return yield* rolesBroken(target, read.read)
      const catalog = read.read.value
      if (catalog === undefined) return yield* missing()
      if (!catalog.on)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.projectOff(projectName), InterlinkText.peer.offRevisit),
        )
      if (catalog.agent === undefined || catalog.agent.hidden)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.agentMissing(body.agentID, projectName), InterlinkText.peer.defaultRevisit),
        )
      if (catalog.read?.state !== "ready")
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.catalogUnknown(body.agentID), InterlinkText.peer.defaultRevisit),
        )
      const agentID = catalog.agent.id as string
      const profiles = catalog.read.profiles
      const aliases = profiles.map((profile) => profile.alias)
      if (profiles.length > 0 && body.model !== undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.rawModel(agentID, aliases), InterlinkText.peer.defaultRevisit),
        )
      if (profiles.length === 0 && body.modelProfile !== undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.unprofiled(agentID), InterlinkText.peer.defaultRevisit),
        )
      // Native's own default (`il/plugin.ts` `startSession`'s `choose`): the profile on the agent's selected default
      // model, else the first. Named in the typed refusal, never chosen silently (F3 M7).
      const selected = catalog.read.default
      const fallback =
        profiles.find(
          (profile) => profile.model.providerID === selected?.providerID && profile.model.id === selected.id,
        ) ?? profiles[0]
      const typed = (code: "alias-required" | "alias-unknown", reason: string): FinalRefusal => ({
        ...refusal(reason, InterlinkText.peer.aliasRevisit(fallback.alias)),
        detail: { code, agentID, defaultAlias: fallback.alias, aliases, aliasesComplete: true },
      })
      const self = own()!
      if (profiles.length > 0 && body.modelProfile === undefined)
        return yield* refuse(
          incoming,
          typed(
            "alias-required",
            InterlinkText.peer.aliasRequired(
              agentID,
              projectName,
              serverOf(self.hostID, self.serviceID, member.contextID),
              fallback.alias,
              aliases,
            ),
          ),
        )
      const chosen = profiles.find((profile) => profile.alias === body.modelProfile)
      if (profiles.length > 0 && chosen === undefined)
        return yield* refuse(
          incoming,
          typed("alias-unknown", InterlinkText.peer.aliasUnknown(agentID, body.modelProfile ?? "", aliases)),
        )
      if (!catalog.reachable)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.noReturnToolAgent(agentID), InterlinkText.peer.defaultRevisit),
        )
      // Step 4: the item's resources must equal what B would assert: the agent, and the alias of the profile B uses.
      const resources = InterlinkIdentity.resources(
        agentID,
        chosen === undefined ? { state: "none" } : { state: "known", alias: chosen.alias },
      )
      if ([...item.resources].sort().join("\n") !== [...resources].sort().join("\n"))
        return yield* refuse(incoming, refusal(InterlinkText.peer.changed, InterlinkText.peer.changedRevisit))
      // The model, as native start decides it: the preflighted profile model, else the raw model served there.
      const unavailable = (model: string) =>
        refuse(incoming, refusal(InterlinkText.peer.unavailableModel(model), InterlinkText.peer.defaultRevisit))
      if (chosen !== undefined && catalog.selection === undefined) return yield* unavailable(chosen.alias)
      const parsed =
        catalog.selection !== undefined || raw === undefined
          ? Option.some(catalog.selection)
          : yield* Effect.option(Effect.try({ try: () => Model.Ref.parse(raw), catch: () => undefined }))
      if (Option.isNone(parsed)) return yield* unavailable(raw ?? "")
      const model = parsed.value
      if (model !== undefined && !catalog.available.has(`${model.providerID}/${model.id}`))
        return yield* unavailable(`${model.providerID}/${model.id}`)
      // Steps 5-6: B chooses the session ID, and reserves the start in one decision transaction.
      const sessionID = SessionSchema.ID.create()
      const at = yield* now
      const sentAt = Date.parse(item.sentAt) || undefined
      const payload: InterlinkSql.Payload = {
        ...rowPart.peerPayload({
          kind: "task",
          attested: attestedOf(incoming, label),
          task: item.id as ID,
          prompt: body.text,
          delivery: "queue",
          at,
          sentAt,
          server: serverOf(member.hostID, member.serviceID, member.contextID),
        }),
        type: "user",
        create: { location: where, agent: agentID, ...(model === undefined ? {} : { model }) },
      }
      const reservation = yield* decide(member, (epoch) =>
        Effect.gen(function* () {
          if (yield* collides(item.id)) return "collision" as const
          yield* InterlinkPeerScope.cut(peer, "k.decision.before-gate")
          if (!linked()) return yield* deferred(InterlinkText.peer.starting)
          yield* InterlinkPeerReceipts.reserveStart(db, {
            id: item.id as ID,
            sessionID,
            payload,
            peer: {
              service: member.serviceID,
              host: member.hostID,
              context: member.contextID,
              session: start.attestation.sessionID,
              sentAt: sentAt ?? null,
              epoch,
            },
            digest: incoming.frozen.digest,
            at,
          })
          return { type: "committed", at } as const
        }),
      )
      if (reservation === "collision") return yield* collided(incoming)
      if (!("type" in reservation) || reservation.type !== "committed") return reservation as ReceiverObservation
      observePair(incoming, sessionID, reservation.at)
      // Steps 7-8.
      return yield* prepareAndSettle(member.serviceID, (yield* sendPart.outbox.peerRow(item.id as ID))!)
    })

    // ---- A cancel from the task's caller (K 3.6 at B) -------------------------------------------------------------

    /**
     * Step 4: C's receipt settles from T's facts after the shared entry, never from which write won (M8, R1-M4's
     * order). The entry re-runs from C's frozen input on every pass, so a retry after a crash gives the holder the
     * caller's own words; still open → `reserved`.
     */
    const carryOut = Effect.fnUntraced(function* (service: string, id: string, targetID: ID) {
      const first = yield* receiptOf(service, id)
      if (first === undefined) return yield* reserved(InterlinkText.peer.cancelling)
      if (first.decision !== "pending") return yield* answerStored(first)
      const reason = (first.pending_input as { readonly reason?: string } | null)?.reason
      yield* sendPart.cancelEntry(targetID, {}, InterlinkText.notice.cancelled(targetID, reason), true)
      const at = yield* now
      const settled = yield* atomically(
        Effect.gen(function* () {
          const current = (yield* receiptOf(service, id))!
          const target = yield* sendPart.outbox.peerRow(targetID)
          if (current.decision !== "pending" || target === undefined) return current
          const outcome = InterlinkPeerReceipts.cancelOutcome(target, yield* receiptOf(service, targetID), stamp)
          if (outcome === undefined) return current
          return yield* InterlinkPeerReceipts.settle(db, current, { decision: "accepted", result: outcome }, at)
        }),
      )
      if (settled.decision === "pending") return yield* reserved(InterlinkText.peer.cancelling)
      return yield* answerStored(settled)
    })

    /**
     * Steps 1-2: the party check, then one arbitration transaction reading C's receipt, the fence, T's receipt and
     * T's row. T unseen → T's tombstone (kind: C's `targetKind`) and C's `tombstoned`, together; T decided without a
     * row's work (refused, tombstoned, closed before or without its input) → C's answer now; an accepted message →
     * "already delivered" (no recall); T's row → C `pending` with T and C's reason frozen, then step 3 outside.
     */
    const cancelAt = Effect.fnUntraced(function* (incoming: Incoming) {
      const { member, item } = incoming
      const cancel = item as Extract<Item, { kind: "cancel" }>
      const { targetItemID, targetKind, reason } = cancel.payload
      const targetID = targetItemID as ID
      const caller = cancel.attestation.sessionID
      const decided = yield* decide(member, (epoch) =>
        Effect.gen(function* () {
          // A concurrent copy may have decided C since the replay read.
          const mine = yield* receiptOf(member.serviceID, item.id)
          if (mine !== undefined) return { type: "stored", receipt: mine } as const
          const target = yield* sendPart.outbox.peerRow(targetID)
          const original = yield* receiptOf(member.serviceID, targetID)
          const party =
            (target === undefined ||
              (target.sender_session === null &&
                target.peer_service === member.serviceID &&
                target.peer_context === member.contextID &&
                target.peer_session === caller)) &&
            (original === undefined || original.context === member.contextID)
          yield* InterlinkPeerScope.cut(peer, "k.decision.before-gate")
          if (!linked()) return yield* deferred(InterlinkText.peer.starting)
          if (!party) {
            const refused = refusal(InterlinkText.peer.notParty(targetItemID), InterlinkText.peer.revisitNew)
            return { type: "stored", receipt: yield* writeRefusal(incoming, refused, epoch) } as const
          }
          const at = yield* now
          const accept = (result: CancelResult) =>
            Effect.gen(function* () {
              yield* db
                .insert(Receipts)
                .values({
                  peer_service: member.serviceID,
                  id: item.id as ID,
                  context: member.contextID,
                  kind: "cancel",
                  digest: incoming.frozen.digest,
                  decision: "accepted",
                  result: result as unknown as Record<string, unknown>,
                  target: targetID,
                  epoch,
                  time_created: at,
                  time_decided: at,
                })
                .run()
                .pipe(Effect.orDie)
              return { type: "stored", receipt: (yield* receiptOf(member.serviceID, item.id))! } as const
            })
          if (target === undefined && original === undefined) {
            // T never seen: its tombstone and C's decision commit together (S67); a late T meets the tombstone.
            const tombstone: TombstoneDecision = {
              type: "tombstone",
              at: stamp(at),
              cause: targetKind === "message" ? "withdrawn-before-arrival" : "cancelled-before-arrival",
              causedByItemID: item.id,
            }
            yield* db
              .insert(Receipts)
              .values({
                peer_service: member.serviceID,
                id: targetID,
                context: member.contextID,
                kind: targetKind,
                digest: null,
                decision: "tombstone",
                result: tombstone as unknown as Record<string, unknown>,
                epoch,
                time_created: at,
                time_decided: at,
              })
              .run()
              .pipe(Effect.orDie)
            return yield* accept({
              kind: "tombstoned",
              original: { itemID: targetItemID, kind: targetKind, digest: null, decision: tombstone },
            })
          }
          const first = original === undefined ? undefined : InterlinkPeerReceipts.original(original)
          if (original?.decision === "refused")
            return yield* accept({
              kind: "never-admitted",
              original: first as Extract<CancelResult, { kind: "never-admitted" }>["original"],
            })
          if (original?.decision === "tombstone")
            return yield* accept({
              kind: "tombstoned",
              original: first as Extract<CancelResult, { kind: "tombstoned" }>["original"],
            })
          if (
            target !== undefined &&
            (original?.decision === "closed-before-input" || original?.decision === "closed-input-unconfirmed")
          )
            return yield* accept({
              kind: "already-closed",
              state: InterlinkPeerItems.taskState(target, stamp) as ClosedTaskState,
              original: first ?? null,
            })
          // A receipt with no row should not exist (rows are never deleted): nothing is decided, and it is logged.
          if (target === undefined) return "orphan" as const
          if (target.kind === "message") return yield* accept({ kind: "already-delivered" })
          yield* db
            .insert(Receipts)
            .values({
              peer_service: member.serviceID,
              id: item.id as ID,
              context: member.contextID,
              kind: "cancel",
              digest: incoming.frozen.digest,
              decision: "pending",
              target: targetID,
              pending_input: { reason },
              epoch,
              time_created: at,
            })
            .run()
            .pipe(Effect.orDie)
          return { type: "run" } as const
        }),
      )
      if (decided === "orphan") {
        yield* Effect.logWarning("Interlink cancel's target has a receipt but no row", { id: item.id, targetItemID })
        return yield* deferred(InterlinkText.peer.busy)
      }
      if (decided.type === "stored")
        return decided.receipt.decision === "pending"
          ? yield* joinPending(incoming, decided.receipt)
          : yield* answerStored(decided.receipt)
      if (decided.type === "run") return yield* carryOut(member.serviceID, item.id, targetID)
      return decided as ReceiverObservation
    })

    // ---- At A: returns, notices and the holder's citing messages (K 3.3, 3.5, 3.7, 5.3) ---------------------------

    type Settlement = Extract<Item, { kind: "return" | "notice" | "message" }>
    type OutRow = typeof Out.$inferSelect

    const outboxOf = (id: string) =>
      db
        .select()
        .from(Out)
        .where(eq(Out.id, id as ID))
        .get()
        .pipe(Effect.orDie)

    /** The outbox item a settlement cites, and the kinds it may cite (N 16.2.3's targets). */
    const citedOf = (item: Settlement) => {
      if (item.kind === "return") return { target: item.payload.taskID, kinds: ["task", "start"] }
      if (item.kind === "message")
        return { target: (item.payload as { taskID: string }).taskID, kinds: ["task", "start"] }
      const kinds =
        item.payload.type === "task-closed"
          ? ["task", "start"]
          : item.payload.type === "message-undeliverable"
            ? ["message"]
            : ["task", "start", "message"]
      return { target: item.payload.targetItemID, kinds }
    }

    /**
     * K 3.5 step 1: the cited item is this service's, to that peer, in that context, sent to the attested session; or a
     * start whose answer never arrived, whose session the item names first (R1 LOW-8: bound in the decision).
     */
    const partyOf = (incoming: Incoming, target: OutRow | undefined, kinds: readonly string[]) => {
      const attested = (incoming.item as Settlement).attestation.sessionID
      if (
        target === undefined ||
        !kinds.includes(target.kind) ||
        target.peer_service !== incoming.member.serviceID ||
        target.context !== incoming.member.contextID
      )
        return undefined
      if (target.peer_session === null) return target.kind === "start" ? { bind: attested } : undefined
      return target.peer_session === attested ? {} : undefined
    }

    /** The evidence a settlement carries about its task, for the merge (K 5.3); none for a message's notice. */
    const evidenceOf = (item: Settlement, target: OutRow): InterlinkPeerMerge.Evidence | undefined => {
      const sessionID = item.attestation.sessionID
      if (target.kind === "message") return undefined
      if (item.kind === "return") return { kind: "return", at: item.payload.reportedAt, sessionID }
      if (item.kind === "message") return { kind: "accepted", sessionID }
      if (item.payload.type === "task-closed") return { kind: "close-notice", state: item.payload.state, sessionID }
      return { kind: "failure-notice", sessionID }
    }

    /** A notice's native kind on A's row, which `told` and the views read. */
    const noticeKind = (payload: Extract<Settlement, { kind: "notice" }>["payload"]): InterlinkSql.Notice =>
      payload.type === "turn-failed"
        ? "failed"
        : payload.type === "task-closed" && (payload.state.state === "stopped" || payload.state.state === "cancelled")
          ? payload.state.state
          : "closed"

    /** What A's session is told: the return's or message's text, or a notice in A's words from its typed body. */
    const textOf = (item: Settlement, target: OutRow, server: string) => {
      if (item.kind !== "notice") return item.payload.text
      const payload = item.payload
      if (payload.type === "task-closed")
        return InterlinkText.peer.closed(target.id, server, payload.state.state, payload.state.reason)
      if (payload.type === "turn-failed") return InterlinkText.peer.turnFailed(target.id, server, payload.error)
      return InterlinkText.peer.undelivered(target.id, server, InterlinkText.peer.messageLost[payload.cause])
    }

    /**
     * K 3.5 and 3.7 at A, and K 3.3's holder citation: one transaction under the fence for T's lifetime, the merge
     * from T's view as it stands, the inbound row and its receipt; then native admission, by the merge's mode. A
     * message's notice records its cause on the message's row and touches no task (R3 S42).
     */
    const atCaller = Effect.fnUntraced(function* (incoming: Incoming, label: string) {
      const { member } = incoming
      const item = incoming.item as Settlement
      const cited = citedOf(item)
      const target = yield* outboxOf(cited.target)
      const party = partyOf(incoming, target, cited.kinds)
      if (party === undefined || target === undefined)
        return yield* refuse(
          incoming,
          refusal(InterlinkText.peer.notParty(cited.target), InterlinkText.peer.revisitNew),
        )
      const self = own()!
      const caller = yield* base.store.get(target.local_session)
      if (caller === undefined)
        return yield* refuse(
          incoming,
          refusal(
            InterlinkText.peer.callerGone(cited.target, serverOf(self.hostID, self.serviceID, member.contextID)),
            InterlinkText.peer.revisitNew,
          ),
        )
      const citing = item.kind === "message"
      const facts = citing ? yield* peer.items!.describe(caller.id as SessionID) : undefined
      const server = serverOf(member.hostID, member.serviceID, member.contextID)
      const failed = item.kind === "notice" && item.payload.type === "turn-failed" && caller.outcome === "failed"
      const decided = yield* decide(member, (epoch) =>
        Effect.gen(function* () {
          const fresh = yield* outboxOf(target.id)
          if (fresh === undefined || fresh.epoch !== epoch)
            return yield* writeRefusal(
              incoming,
              refusal(InterlinkText.peer.olderLifetime(target.id, member.contextID), InterlinkText.peer.revisitNew),
              epoch,
            ).pipe(Effect.map((stored) => ({ type: "stored", receipt: stored }) as const))
          if (party.bind !== undefined && fresh.peer_session !== null && fresh.peer_session !== party.bind)
            return yield* writeRefusal(
              incoming,
              refusal(InterlinkText.peer.notParty(target.id), InterlinkText.peer.revisitNew),
              epoch,
            ).pipe(Effect.map((stored) => ({ type: "stored", receipt: stored }) as const))
          if (yield* collides(item.id)) return { type: "collision" } as const
          yield* InterlinkPeerScope.cut(peer, "k.decision.before-gate")
          if (!linked()) return { type: "answer", answer: yield* deferred(InterlinkText.peer.starting) } as const
          const at = yield* now
          const evidence = evidenceOf(item, fresh)
          const merged =
            evidence === undefined
              ? undefined
              : InterlinkPeerMerge.merge(InterlinkPeerMerge.viewOf(fresh, stamp), evidence)
          if (merged !== undefined)
            yield* db
              .update(Out)
              .set({
                ...InterlinkPeerMerge.columnsOf(merged.view, fresh),
                ...(item.kind === "return" && fresh.return_id === null ? { return_id: item.id as ID } : {}),
                ...(merged.view.state !== "open" && fresh.closed_seen_at === null ? { closed_seen_at: at } : {}),
                // K 2.5: evidence of acceptance stops T's retries; a claim in flight still resolves by its own reply.
                ...(merged.view.admission === "accepted" &&
                (fresh.delivery === "owed" || fresh.delivery === "uncertain")
                  ? { delivery: "accepted" }
                  : {}),
              })
              .where(eq(Out.id, fresh.id))
              .run()
              .pipe(Effect.orDie)
          else if (item.kind === "notice")
            yield* db
              .update(Out)
              .set({
                task_reason:
                  InterlinkText.peer.messageLost[
                    item.payload.type === "message-undeliverable" ? item.payload.cause : "turn-failed"
                  ],
              })
              .where(eq(Out.id, fresh.id))
              .run()
              .pipe(Effect.orDie)
          // A citation held on T's admission may now go (K 5.2): the worker wakes after this commit.
          if (merged !== undefined) yield* InterlinkPeerScope.mark
          const admit = merged?.conflict !== undefined ? undefined : merged?.admit
          const history =
            merged?.conflict !== undefined
              ? InterlinkText.peer.history.conflict
              : admit?.mode !== "passive"
                ? undefined
                : admit.history === "after-close"
                  ? InterlinkText.peer.history["after-close"](
                      merged!.view.state,
                      merged!.view.closedAt === null ? undefined : Date.parse(merged!.view.closedAt),
                    )
                  : InterlinkText.peer.history[admit.history]
          const kind = item.kind
          yield* db
            .insert(Rows)
            .values({
              id: item.id as ID,
              schema_version: InterlinkSql.SCHEMA_VERSION,
              kind,
              ...(kind === "notice" ? { notice: noticeKind(item.payload) } : {}),
              task: fresh.id,
              sender_session: null,
              recipient_session: caller.id,
              created: false,
              payload: rowPart.peerPayload({
                kind,
                attested: attestedOf(incoming, label),
                task: fresh.id,
                prompt: textOf(item, fresh, server),
                delivery: kind === "message" ? item.payload.delivery : "steer",
                at,
                sentAt: Date.parse(item.sentAt) || undefined,
                server,
                wake: merged?.conflict === undefined && admit?.mode !== "passive" && !failed,
                history,
              }),
              admitted: "pending",
              followups: 0,
              time_created: at,
              peer_service: member.serviceID,
              peer_host: member.hostID,
              peer_context: member.contextID,
              peer_session: item.attestation.sessionID,
              peer_sent_at: Date.parse(item.sentAt) || null,
              peer_epoch: epoch,
            })
            .run()
            .pipe(Effect.orDie)
          const recorded = {
            kind: kind === "return" ? "return-recorded" : "notice-recorded",
            itemID: item.id,
            targetItemID: fresh.id,
            recordedAt: stamp(at),
          }
          yield* db
            .insert(Receipts)
            .values({
              peer_service: member.serviceID,
              id: item.id as ID,
              context: member.contextID,
              kind,
              digest: incoming.frozen.digest,
              decision: "accepted",
              result: citing ? committed(facts!, "message") : recorded,
              row_id: item.id as ID,
              epoch,
              time_created: at,
              time_decided: at,
            })
            .run()
            .pipe(Effect.orDie)
          return { type: "committed", at, bound: merged?.bound, cited: fresh } as const
        }),
      )
      if (decided.type === "collision") return yield* collided(incoming)
      if (decided.type === "stored") return yield* answerStored(decided.receipt)
      if (decided.type === "answer") return decided.answer
      if (decided.type !== "committed") return decided as ReceiverObservation
      // K 7.2 (R-M8): a start's pair, bound once by the merge's write that first set its session; the caller exists.
      if (decided.bound !== undefined && decided.cited.kind === "start") {
        const start = decided.cited.payload as unknown as Extract<Item, { kind: "start" }> | null
        limits.observe(caller.id, remoteParty(member.serviceID, decided.bound) as SessionID, {
          id: decided.cited.id,
          kind: "task",
          from: caller.id,
          at: decided.at,
          first: InterlinkText.firstLine(start?.payload.text ?? ""),
        })
      }
      // K 3.5 step 4: native admission, as today; a citing message is a peer input, through the guard.
      const started = new Set<SessionID>()
      yield* Effect.uninterruptible(rowPart.admitUnder(caller.id, item.id as ID, undefined, started))
      if (!citing) return yield* answerStored((yield* receiptOf(member.serviceID, item.id))!)
      observePair(incoming, caller.id, decided.at)
      return yield* fillAndAnswer(member.serviceID, item.id as ID, caller.id, "message", started.has(caller.id))
    })

    return {
      receive,
      decide,
      refuse,
      answerStored,
      seal,
      attestedOf,
      labelOf,
      deferred,
      refusal,
      linked,
      collides,
      resumePending,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
