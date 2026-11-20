// ACF: CP-ocp-113 slice 4 (K 3.4, 3.6 at B; CP-ocp-113 2.4, 2.5). B's `receive` for a remote start and a cancel:
// the reservation, its preparation and its settlement from facts with the witness; a copy that joins the reservation
// before any policy check (K-FI-S57, S61); a hold before and after the reservation (K-FI-7H1); the typed alias
// refusals on a cold profiled project (K-FI-M7); the holder's return in both orders (K-FI-H3, B side); a payload
// cleared then a conflicting copy (K-FI-S60); and the cancel's arbitration: T unseen (K-FI-S66 pair side, S67), T
// accepted (S66), the frozen reason on a join (RK6, B side), a start closed before its input (R1H1c, cancel), the
// party check and a message's "already delivered". Synthetic IDs in N's shapes only.
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import type { FinalRefusal, Validity } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerReceipts } from "@opencode/core/acf/interlink/peer/receipts"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionSchema } from "@opencode/core/session/schema"
import { allow, configuration, eventually, location, withDir } from "../harness"
import { located, promote, validityDouble } from "./harness"
import {
  A,
  CALLER,
  CONTEXT,
  HOST,
  decision,
  holder,
  member,
  offer,
  receiptOf,
  rowOf,
  setup,
  task,
} from "./receive.fixtures"

type Made = Effect.Success<ReturnType<typeof setup>>
type Offered = ReturnType<typeof offer>

const startBody = (dir: string, input: { agentID?: string; modelProfile?: string; text?: string } = {}) => ({
  kind: "start" as const,
  payload: {
    targetProject: { kind: "directory" as const, value: dir },
    agentID: input.agentID ?? "principal",
    ...(input.modelProfile === undefined ? {} : { modelProfile: input.modelProfile }),
    text: input.text ?? "start here",
  },
})

const cancelBody = (
  target: string,
  targetKind: "task" | "start" | "message" = "task",
  reason = "no longer needed",
) => ({
  kind: "cancel" as const,
  payload: { targetItemID: target, targetKind, reason },
})

const held: Validity = {
  type: "held",
  evidence: {
    contextID: CONTEXT,
    affectedAdmissionIDs: [member.admission],
    recordIDs: ["rec_fixture"],
    viewRevision: "1",
    observedAt: new Date(0).toISOString(),
    reason: "authority-incomplete",
  },
}

const valid: Validity = { type: "valid", admission: member.admission, ownAdmission: member.ownAdmission }

const setScope = (made: Made, state: "valid" | "held") =>
  made.base.db
    .update(InterlinkPeerTables.ScopeTable)
    .set({ state })
    .where(eq(InterlinkPeerTables.ScopeTable.peer_service, A))
    .run()
    .pipe(Effect.orDie)

/**
 * A start's reservation as B's decision transaction commits it (K 3.4 step 6), with the scope its fence inserted on
 * first contact, and nothing prepared: B stopped before step 7.
 */
const reserve = (made: Made, dir: string, offered: Offered) =>
  Effect.gen(function* () {
    const at = Date.now()
    const where = yield* location(dir)
    const sessionID = SessionSchema.ID.create()
    yield* made.base.db
      .insert(InterlinkPeerTables.ScopeTable)
      .values({
        peer_service: A,
        context: CONTEXT,
        admission: member.admission,
        own_admission: member.ownAdmission,
        epoch: 1,
        state: "valid",
        since: at,
        swept: false,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* InterlinkPeerReceipts.reserveStart(made.base.db, {
      id: offered.item.id as never,
      sessionID,
      payload: {
        ...made.rowPart.peerPayload({
          kind: "task",
          attested: made.receivePart.attestedOf({ member, ...offered }, "workstation:daily"),
          task: offered.item.id as never,
          prompt: "start here",
          delivery: "queue",
          at,
          server: "daily",
        }),
        type: "user",
        create: { location: where, agent: "principal" },
      },
      peer: { service: A, host: HOST, context: CONTEXT, session: CALLER, sentAt: at, epoch: 1 },
      digest: offered.frozen.digest,
      at,
    })
    return sessionID
  })

const existing = (made: Made) => (sessionID: string) => made.base.store.get(sessionID as never)

describe("a remote new-session start at B (K 3.4)", () => {
  located.live(
    "reserved, prepared and settled `accepted` from facts, with K's origin on the first prompt; a replay answers it unchanged; a conflicting copy after promotion is refused (K-FI-S60)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          yield* holder(dir)
          const { item, frozen, attempt } = offer(startBody(dir))
          const first = yield* made.receivePart.receive(member, attempt, frozen)
          const accepted = decision(first) as { type: string; result: Record<string, unknown> }
          expect(accepted.type).toBe("accepted")
          expect(accepted.result.kind).toBe("start-input")
          const sessionID = accepted.result.sessionID as string
          const row = yield* rowOf(made.base.db, item.id)
          expect(row).toMatchObject({
            created: true,
            sender_session: null,
            recipient_session: sessionID,
            peer_service: A,
            peer_session: CALLER,
            peer_epoch: 1,
          })
          expect(row?.created_at).not.toBeNull()
          expect(row?.enqueued_seq).not.toBeNull()
          const receipt = yield* receiptOf(made.base.db, item.id)
          expect(receipt).toMatchObject({ decision: "accepted", kind: "start" })
          expect(receipt?.result_sealed_at).not.toBeNull()
          const created = yield* existing(made)(sessionID)
          expect(created?.agent).toBe("principal" as never)
          expect(created?.parentID).toBeUndefined()
          const inbox = yield* Session.Service.use((sessions) => sessions.inbox(sessionID as never))
          expect(inbox.map((entry) => [entry.id as string, entry.type as string])).toEqual([[item.id, "user"]])
          const origin = AcfOrigin.read((inbox[0].payload as { metadata: Record<string, unknown> }).metadata)
          expect(origin?.channel).toBe("interlink-peer")
          expect(origin?.sender).toBeUndefined()
          // The new pair's first exchange, counted once.
          expect(made.gatePart.limits.count(sessionID as never, `${A}/${CALLER}` as never)).toBe(1)
          expect(yield* made.receivePart.receive(member, attempt, frozen)).toEqual(first)
          expect(made.gatePart.limits.count(sessionID as never, `${A}/${CALLER}` as never)).toBe(1)
          // K-FI-S60: promotion clears the payload; the receipt keeps the digest a later copy is checked against.
          yield* promote(sessionID as never)
          expect((yield* rowOf(made.base.db, item.id))?.payload).toBeNull()
          const copy = offer(startBody(dir, { text: "other text" }), { id: item.id })
          const conflict = decision(yield* made.receivePart.receive(member, copy.attempt, copy.frozen)) as FinalRefusal
          expect(conflict.type).toBe("refused")
          expect(conflict.reason).toContain("already used here")
          expect((yield* receiptOf(made.base.db, item.id))?.decision).toBe("accepted")
        }),
      ),
  )

  located.live(
    "K-FI-S57, S61: a copy of a reserved start joins it before any policy check and settles it, though the project turned Interlink off; pair side: a fresh start is decided afresh and refused",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          yield* holder(dir)
          const reserved = offer(startBody(dir))
          const sessionID = yield* reserve(made, dir, reserved)
          // The policy changes before the copy arrives.
          const where = yield* location(dir, { ...configuration, interlink: { enabled: false } })
          const locations = yield* LocationServiceMap.Service
          yield* locations.invalidate(LocationServiceMap.canonical(where))
          const joined = decision(yield* made.receivePart.receive(member, reserved.attempt, reserved.frozen)) as {
            type: string
            result: Record<string, unknown>
          }
          expect(joined.type).toBe("accepted")
          expect(joined.result.sessionID).toBe(sessionID)
          expect((yield* existing(made)(sessionID))?.id).toBe(sessionID)
          // Pair side: no reservation committed, so the policy decides.
          const fresh = offer(startBody(dir))
          const refused = decision(yield* made.receivePart.receive(member, fresh.attempt, fresh.frozen)) as FinalRefusal
          expect(refused.type).toBe("refused")
          expect(refused.reason).toContain("Interlink is off in project")
          expect(yield* rowOf(made.base.db, fresh.item.id)).toBeUndefined()
        }),
      ),
  )

  located.live(
    "K-FI-7H1: held before the reservation defers with nothing written; held after it answers `reserved` and prepares nothing until restored; 1a variant: past the wait `reserved`, then settled in the background",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const box: { value: Validity } = { value: held }
          const made = yield* setup("linked", { validity: validityDouble(() => box.value).read })
          yield* holder(dir)
          const before = offer(startBody(dir))
          expect((yield* made.receivePart.receive(member, before.attempt, before.frozen)).type).toBe("deferred")
          expect(yield* receiptOf(made.base.db, before.item.id)).toBeUndefined()
          expect(yield* rowOf(made.base.db, before.item.id)).toBeUndefined()
          // After: the reservation committed, then the hold.
          box.value = valid
          const after = offer(startBody(dir))
          const sessionID = yield* reserve(made, dir, after)
          yield* setScope(made, "held")
          const answer = yield* made.receivePart.receive(member, after.attempt, after.frozen)
          expect(answer.type).toBe("reserved")
          expect((yield* rowOf(made.base.db, after.item.id))?.admitted).toBe("pending")
          expect(yield* existing(made)(sessionID)).toBeUndefined()
          expect((yield* receiptOf(made.base.db, after.item.id))?.decision).toBe("pending")
          // Restored: the next copy prepares and settles.
          yield* setScope(made, "valid")
          const restored = decision(yield* made.receivePart.receive(member, after.attempt, after.frozen))
          expect(restored?.type).toBe("accepted")
          expect((yield* existing(made)(sessionID))?.id).toBe(sessionID)
          // 1a variant: no hold; the preparation outlives the wait.
          const slow = yield* setup("linked", { peer: { coldLoadWaitMs: 0 } })
          const late = offer(startBody(dir))
          const first = yield* slow.receivePart.receive(member, late.attempt, late.frozen)
          if (first.type === "reserved") {
            expect(first.observation).toContain("being prepared")
            yield* eventually(
              receiptOf(slow.base.db, late.item.id).pipe(Effect.map((found) => found?.decision === "accepted")),
            )
          }
          expect(decision(yield* slow.receivePart.receive(member, late.attempt, late.frozen))?.type).toBe("accepted")
        }),
      ),
  )

  located.live(
    "K-FI-M7: a cold profiled project: no alias refused, typed, naming native's default and the aliases; the alias named is accepted; an alias no longer offered is refused likewise; resources B would not assert are refused",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const profiled = {
            providers: { test: { models: { parent: {}, other: {} } } },
            agents: {
              ...configuration.agents,
              profiled: {
                mode: "primary",
                permissions: allow,
                model_profiles: [
                  { alias: "one", model: "test/parent" },
                  { alias: "two", model: "test/other" },
                ],
              },
            },
          }
          const made = yield* setup()
          yield* holder(dir, profiled)
          const locations = yield* LocationServiceMap.Service
          yield* locations.invalidate(LocationServiceMap.canonical(yield* location(dir, profiled)))
          const none = offer(startBody(dir, { agentID: "profiled" }), { resources: ["profiled"] })
          const required = decision(yield* made.receivePart.receive(member, none.attempt, none.frozen)) as FinalRefusal
          expect(required.type).toBe("refused")
          expect(required.detail).toEqual({
            code: "alias-required",
            agentID: "profiled",
            defaultAlias: "one",
            aliases: ["one", "two"],
            aliasesComplete: true,
          })
          expect(required.reason).toContain("would select is `one`")
          expect(required.reason).toContain("`two`")
          expect(required.revisit).toContain("model_profile: one")
          // A's retry naming the alias is a new item.
          const named = offer(startBody(dir, { agentID: "profiled", modelProfile: "one" }), {
            resources: ["profiled", "profiled#one"],
          })
          const accepted = decision(yield* made.receivePart.receive(member, named.attempt, named.frozen))
          expect(accepted).toMatchObject({ type: "accepted" })
          const old = offer(startBody(dir, { agentID: "profiled", modelProfile: "old-alias" }), {
            resources: ["profiled", "profiled#old-alias"],
          })
          const unknown = decision(yield* made.receivePart.receive(member, old.attempt, old.frozen)) as FinalRefusal
          expect(unknown.detail?.code).toBe("alias-unknown")
          expect(unknown.detail?.aliases).toEqual(["one", "two"])
          const wrong = offer(startBody(dir, { agentID: "profiled", modelProfile: "one" }), { resources: ["profiled"] })
          const changed = decision(yield* made.receivePart.receive(member, wrong.attempt, wrong.frozen)) as FinalRefusal
          expect(changed.reason).toContain("changed")
          expect(yield* rowOf(made.base.db, wrong.item.id)).toBeUndefined()
        }),
      ),
  )

  located.live(
    "K-FI-H3 (B side): the holder's return settles a still-pending start first, and a later copy reuses that decision; settler first, the return finds it settled; control: a first input that failed is refused, never accepted",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          yield* holder(dir)
          const returnOf = (task: string, sessionID: string, call: string) =>
            Effect.exit(
              made.sendPart.answer({
                task: task as never,
                sender: {
                  sessionID: sessionID as never,
                  messageID: "msg_000000000000FixtureRetn01" as never,
                  callID: call,
                  identity: {} as never,
                },
                prompt: "done",
              }),
            )
          // Order 1: prepared, not yet settled; the holder returns first.
          const first = offer(startBody(dir))
          const sessionID = yield* reserve(made, dir, first)
          yield* made.sendPart.finishFirst((yield* rowOf(made.base.db, first.item.id))!)
          expect((yield* receiptOf(made.base.db, first.item.id))?.decision).toBe("pending")
          yield* returnOf(first.item.id, sessionID, "call_fixture_return_1")
          expect((yield* receiptOf(made.base.db, first.item.id))?.decision).toBe("accepted")
          expect((yield* rowOf(made.base.db, first.item.id))?.state).toBe("returned")
          const copy = decision(yield* made.receivePart.receive(member, first.attempt, first.frozen))
          expect(copy?.type).toBe("accepted")
          // Order 2: the normal settler first; the return then finds the receipt settled.
          const second = offer(startBody(dir))
          const settled = decision(yield* made.receivePart.receive(member, second.attempt, second.frozen)) as {
            result: { sessionID: string }
          }
          yield* returnOf(second.item.id, settled.result.sessionID, "call_fixture_return_2")
          expect((yield* rowOf(made.base.db, second.item.id))?.state).toBe("returned")
          expect((yield* receiptOf(made.base.db, second.item.id))?.decision).toBe("accepted")
          // Control: created, then deleted before its first prompt ran: no acceptance evidence exists.
          const failed = offer(startBody(dir))
          const gone = yield* reserve(made, dir, failed)
          const sessions = yield* Session.Service
          yield* sessions.create({ id: gone as never, location: yield* location(dir), agent: "principal" as never })
          yield* sessions.remove(gone as never)
          const refused = decision(yield* made.receivePart.receive(member, failed.attempt, failed.frozen))
          expect(refused?.type).toBe("refused")
          expect((yield* receiptOf(made.base.db, failed.item.id))?.decision).toBe("refused")
        }),
      ),
  )
})

describe("a cancel from the task's caller at B (K 3.6)", () => {
  located.live(
    "K-FI-S66 pair side, S67: T unseen is tombstoned with C's decision in one transaction; C's retry gets `tombstoned`; the late T meets the tombstone",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const target = yield* holder(dir)
          const original = offer(task(), { to: target.id })
          const cancel = offer(cancelBody(original.item.id), { resources: [] })
          const answer = decision(yield* made.receivePart.receive(member, cancel.attempt, cancel.frozen)) as {
            type: string
            result: { kind: string; original: { decision: { type: string; causedByItemID: string } } }
          }
          expect(answer.type).toBe("accepted")
          expect(answer.result.kind).toBe("tombstoned")
          expect(answer.result.original.decision.causedByItemID).toBe(cancel.item.id)
          expect(yield* receiptOf(made.base.db, original.item.id)).toMatchObject({
            decision: "tombstone",
            kind: "task",
          })
          expect(decision(yield* made.receivePart.receive(member, cancel.attempt, cancel.frozen))).toEqual(
            answer as never,
          )
          const late = decision(yield* made.receivePart.receive(member, original.attempt, original.frozen))
          expect(late?.type).toBe("tombstone")
          expect(yield* rowOf(made.base.db, original.item.id)).toBeUndefined()
        }),
      ),
  )

  located.live(
    "K-FI-S66: T accepted first: C runs the shared cancel entry and settles from T's facts, never naming which cancel won",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const target = yield* holder(dir)
          const original = offer(task(), { to: target.id })
          expect(decision(yield* made.receivePart.receive(member, original.attempt, original.frozen))?.type).toBe(
            "accepted",
          )
          const cancel = offer(cancelBody(original.item.id), { resources: [] })
          const answer = decision(yield* made.receivePart.receive(member, cancel.attempt, cancel.frozen)) as {
            type: string
            result: { kind: string; input: { kind: string } }
          }
          expect(answer.type).toBe("accepted")
          expect(answer.result).toMatchObject({ kind: "cancelled", input: { kind: "withdrawn-before-read" } })
          expect(yield* rowOf(made.base.db, original.item.id)).toMatchObject({
            state: "cancelled",
            admitted: "withdrawn",
          })
          const stored = yield* receiptOf(made.base.db, cancel.item.id)
          expect(stored).toMatchObject({ decision: "accepted", target: original.item.id })
          expect(stored?.pending_input).toBeNull()
        }),
      ),
  )

  located.live(
    "K-FI-RK6 (B side): a cancel left `pending` with its frozen reason is carried out by a copy from that reason; the holder's notice carries the caller's words",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const target = yield* holder(dir)
          const original = offer(task(), { to: target.id })
          expect(decision(yield* made.receivePart.receive(member, original.attempt, original.frozen))?.type).toBe(
            "accepted",
          )
          // T read by its holder, then C's reservation committed with its reason, and B stopped.
          yield* promote(target.id)
          const cancel = offer(cancelBody(original.item.id, "task", "the plan changed"), { resources: [] })
          yield* made.base.db
            .insert(InterlinkPeerTables.ReceiptTable)
            .values({
              peer_service: A,
              id: cancel.item.id as never,
              context: CONTEXT,
              kind: "cancel",
              digest: cancel.frozen.digest,
              decision: "pending",
              target: original.item.id as never,
              pending_input: { reason: "the plan changed" },
              epoch: 1,
              time_created: 1,
            })
            .run()
            .pipe(Effect.orDie)
          const answer = decision(yield* made.receivePart.receive(member, cancel.attempt, cancel.frozen)) as {
            type: string
            result: { kind: string; input: { kind: string } }
          }
          expect(answer.result).toMatchObject({ kind: "cancelled", input: { kind: "notice-stored" } })
          expect((yield* receiptOf(made.base.db, cancel.item.id))?.pending_input).toBeNull()
          const inbox = yield* Session.Service.use((sessions) => sessions.inbox(target.id))
          const told = inbox.find((entry) => JSON.stringify(entry.payload).includes("the plan changed"))
          expect(told).toBeDefined()
        }),
      ),
  )

  located.live(
    "the party check, a message's `already delivered`, and K-FI-R1H1c's cancel: a start closed before its input is `already closed` with its original",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const target = yield* holder(dir)
          const original = offer(task(), { to: target.id })
          expect(decision(yield* made.receivePart.receive(member, original.attempt, original.frozen))?.type).toBe(
            "accepted",
          )
          const stranger = offer(cancelBody(original.item.id), {
            resources: [],
            from: "ses_000000000000FixtureOthr001",
          })
          const refused = decision(yield* made.receivePart.receive(member, stranger.attempt, stranger.frozen))
          expect(refused?.type).toBe("refused")
          expect((yield* rowOf(made.base.db, original.item.id))?.state).toBe("open")
          // A message: no recall.
          const message = offer(
            { kind: "message", payload: { type: "plain", text: "fyi", delivery: "steer" } },
            {
              to: target.id,
            },
          )
          expect(decision(yield* made.receivePart.receive(member, message.attempt, message.frozen))?.type).toBe(
            "accepted",
          )
          const withdraw = offer(cancelBody(message.item.id, "message"), { resources: [] })
          const delivered = decision(yield* made.receivePart.receive(member, withdraw.attempt, withdraw.frozen)) as {
            result: { kind: string }
          }
          expect(delivered.result.kind).toBe("already-delivered")
          // R1H1c: a start stopped before its first prompt reached the session.
          const start = offer(startBody(dir))
          yield* reserve(made, dir, start)
          yield* made.base.db
            .update(InterlinkPeerTables.PeerInterlinkTable)
            .set({ created_at: 5, admitted: "withdrawn", payload: null, state: "stopped", time_closed: 6 })
            .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, start.item.id as never))
            .run()
            .pipe(Effect.orDie)
          const before = decision(yield* made.receivePart.receive(member, start.attempt, start.frozen))
          expect(before?.type).toBe("closed-before-input")
          const late = offer(cancelBody(start.item.id, "start"), { resources: [] })
          const closed = decision(yield* made.receivePart.receive(member, late.attempt, late.frozen)) as {
            result: { kind: string; state: { state: string }; original: { decision: { type: string } } }
          }
          expect(closed.result.kind).toBe("already-closed")
          expect(closed.result.state.state).toBe("stopped")
          expect(closed.result.original.decision.type).toBe("closed-before-input")
        }),
      ),
  )
})
