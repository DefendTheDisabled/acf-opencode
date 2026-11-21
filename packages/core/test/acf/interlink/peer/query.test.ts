// ACF: CP-ocp-113 slice 4 (K 4.4, 8.1, 8.2; CP-ocp-113 4 item 13). B's `query`: party-gated `task` and `reconcile`
// by the asking service's receipt key (K-FI-M5a, B's side), the seal as the only write (K-FI-NH6), the return's
// text, and `lookup`, `session` and `list` from B's own state without building a cold project; `catalog` has no 1a
// caller and is refused. Synthetic IDs in N's shapes only.
import { expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { AuthenticatedMember, QueryPeerObservation } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionMessage } from "@opencode/core/session/message"
import { location, withDir } from "../harness"
import { located } from "./harness"
import { A, CALLER, CONTEXT, decision, holder, member, offer, receiptOf, setup, task } from "./receive.fixtures"

const Receipts = InterlinkPeerTables.ReceiptTable
const Rows = InterlinkPeerTables.PeerInterlinkTable
const Out = InterlinkPeerTables.OutboxTable

const other: AuthenticatedMember = { ...member, serviceID: "srv_" + "c".repeat(52) }

const answered = (observation: QueryPeerObservation) => {
  if (observation.type !== "answer") throw new Error(`not an answer: ${observation.type}`)
  return observation.answer
}

/** A task B accepted from A, held by a fresh loaded session. */
const accepted = (dir: string, made: Effect.Success<ReturnType<typeof setup>>) =>
  Effect.gen(function* () {
    const target = yield* holder(dir)
    const { item, frozen, attempt } = offer(task(), { to: target.id })
    expect(decision(yield* made.receivePart.receive(member, attempt, frozen))?.type).toBe("accepted")
    return { target, id: item.id }
  })

located.live(
  "K-FI-NH6 and M5a (B): `task` answers its party from the receipt, sealing an unsealed result and writing nothing else; another service, or an ID never seen, gets `no record`",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const db = made.base.db
        const { target, id } = yield* accepted(dir, made)
        // The fill landed, but no answer was published yet (a crash before the first answer).
        yield* db
          .update(Receipts)
          .set({ result_sealed_at: null })
          .where(and(eq(Receipts.peer_service, A), eq(Receipts.id, id as never)))
          .run()
          .pipe(Effect.orDie)
        const before = yield* receiptOf(db, id)
        const answer = answered(
          yield* made.queryPart.query(member, CONTEXT, { kind: "task", id: id as never, return: false }),
        )
        expect(answer).toMatchObject({
          kind: "task",
          task: {
            type: "decided",
            id,
            receipt: { itemID: id, kind: "task", decision: { type: "accepted" } },
            task: { holderSessionID: target.id, state: { state: "open" }, returnText: { type: "not-requested" } },
          },
        })
        const after = yield* receiptOf(db, id)
        expect(after?.result_sealed_at).not.toBeNull()
        expect({ ...after, result_sealed_at: null }).toEqual({ ...before, result_sealed_at: null })
        // Another service, and an unseen ID: the same answer, `no record`.
        const stranger = answered(
          yield* made.queryPart.query(other, CONTEXT, { kind: "task", id: id as never, return: false }),
        )
        expect(stranger).toMatchObject({ kind: "task", task: { type: "no-record", id } })
        const unseen = SessionMessage.ID.create()
        expect(
          answered(yield* made.queryPart.query(member, CONTEXT, { kind: "task", id: unseen as never, return: false })),
        ).toMatchObject({ task: { type: "no-record" } })
        // The same service's receipt in another context is not this context's to read (K 8.2).
        yield* db
          .update(Receipts)
          .set({ context: "host:" + "c".repeat(52) })
          .where(and(eq(Receipts.peer_service, A), eq(Receipts.id, id as never)))
          .run()
          .pipe(Effect.orDie)
        expect(
          answered(yield* made.queryPart.query(member, CONTEXT, { kind: "task", id: id as never, return: false })),
        ).toMatchObject({ task: { type: "no-record" } })
      }),
    ),
)

located.live("`reconcile` answers each ID for its party, one page at a time, `reserved` for a pending one", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const made = yield* setup("linked", { peer: { reconcilePage: 2 } })
      const { id } = yield* accepted(dir, made)
      const pending = SessionMessage.ID.create()
      yield* made.base.db
        .insert(Receipts)
        .values({
          peer_service: A,
          id: pending,
          context: CONTEXT,
          kind: "start",
          digest: "a".repeat(52),
          decision: "pending",
          epoch: 1,
          time_created: Date.now(),
        })
        .run()
        .pipe(Effect.orDie)
      const unseen = SessionMessage.ID.create()
      const answer = answered(
        yield* made.queryPart.query(member, CONTEXT, {
          kind: "reconcile",
          ids: [id, pending, unseen] as never,
          return: false,
        }),
      )
      expect(answer).toMatchObject({
        kind: "reconcile",
        tasks: [
          { type: "decided", id },
          { type: "reserved", id: pending, kind: "start" },
        ],
        remaining: [unseen],
      })
    }),
  ),
)

located.live(
  "K 4.4's return text: from the outbox while it is kept, else unavailable; not requested, or not returned, says so",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const db = made.base.db
        const { target, id } = yield* accepted(dir, made)
        const ask = (wanted: boolean) =>
          made.queryPart
            .query(member, CONTEXT, { kind: "task", id: id as never, return: wanted })
            .pipe(Effect.map((observation) => answered(observation) as { task: { task: { returnText: unknown } } }))
        expect((yield* ask(true)).task.task.returnText).toEqual({ type: "not-returned" })
        const returnID = SessionMessage.ID.create()
        yield* db
          .update(Rows)
          .set({ state: "returned", return_id: returnID, time_closed: Date.now() })
          .where(eq(Rows.id, id as never))
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(Out)
          .values({
            id: returnID,
            schema_version: InterlinkSql.SCHEMA_VERSION,
            kind: "return",
            task: id as never,
            notice_key: "return",
            context: CONTEXT,
            epoch: 1,
            peer_service: A,
            peer_session: CALLER,
            local_session: target.id,
            // The shape the outbox keeps (`records.ts` `outValues`): the frozen Item itself, its digest apart.
            payload: { kind: "return", payload: { text: "the answer" } },
            digest: "a".repeat(52),
            delivery: "owed",
            attempts: 0,
            expires_at: Date.now() + 86_400_000,
            time_created: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        expect((yield* ask(true)).task.task).toMatchObject({
          state: { state: "returned" },
          returnText: { type: "available", text: "the answer", source: "outbox" },
          outcomeDelivery: { itemID: returnID, kind: "return", state: "owed" },
        })
        expect((yield* ask(false)).task.task.returnText).toEqual({ type: "not-requested" })
        yield* db.update(Out).set({ payload: null }).where(eq(Out.id, returnID)).run().pipe(Effect.orDie)
        expect((yield* ask(true)).task.task.returnText).toEqual({
          type: "unavailable",
          code: "removed-from-history",
        })
      }),
    ),
)

located.live(
  "`lookup`, `session` and `list` read B's own sessions, a cold one from its stored facts without building it; `catalog` is refused",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const { target, id } = yield* accepted(dir, made)
        const at = (request: Parameters<typeof made.queryPart.query>[2]) =>
          made.queryPart.query(member, CONTEXT, request).pipe(Effect.map(answered))
        expect(yield* at({ kind: "lookup", sessionID: target.id as never })).toMatchObject({
          session: { sessionID: target.id, agentID: "principal", topLevel: true, verification: "loaded" },
        })
        expect(yield* at({ kind: "lookup", sessionID: "ses_000000000000FixtureNone001" as never })).toMatchObject({
          session: null,
        })
        expect(yield* at({ kind: "session", sessionID: target.id as never })).toMatchObject({
          session: {
            activity: { state: "idle" },
            openTasks: [{ id, callerSessionID: CALLER, holderSessionID: target.id }],
            openTaskCount: 1,
            openTasksComplete: true,
          },
        })
        const listed = (yield* at({ kind: "list", after: null, limit: 10 })) as {
          sessions: { descriptor: { sessionID: string } }[]
        }
        expect(listed.sessions.map((entry) => entry.descriptor.sessionID)).toContain(target.id)
        // Cold: answered from stored facts, and the project is not built.
        const locations = yield* LocationServiceMap.Service
        yield* locations.invalidate(LocationServiceMap.canonical(yield* location(dir)))
        expect(yield* made.readPart.loaded(target)).toBe(false)
        expect(yield* at({ kind: "lookup", sessionID: target.id as never })).toMatchObject({
          session: { sessionID: target.id, verification: "stored" },
        })
        expect(yield* made.readPart.loaded(target)).toBe(false)
        const catalog = yield* made.queryPart.query(member, CONTEXT, { kind: "catalog", after: null, limit: 10 })
        expect(catalog.type).toBe("refused")
      }),
    ),
)

located.live("not linked: `deferred`, nothing written; a member of another host: refused", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const made = yield* setup()
      const { id } = yield* accepted(dir, made)
      made.base.peer.readiness = "links-off"
      expect(
        (yield* made.queryPart.query(member, CONTEXT, { kind: "task", id: id as never, return: false })).type,
      ).toBe("deferred")
      made.base.peer.readiness = "linked"
      const foreign = { ...member, hostID: "host_" + "c".repeat(52) }
      expect(
        (yield* made.queryPart.query(foreign, CONTEXT, { kind: "task", id: id as never, return: false })).type,
      ).toBe("refused")
    }),
  ),
)

located.live(
  "the item port's two K-side reads: `describe` gives a session's facts, `attest` its current selection; a session gone is reported without guessing",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const target = yield* holder(dir)
        const facts = yield* made.facts.describe(target.id as never)
        expect(facts).toMatchObject({
          sessionID: target.id,
          started: null,
          inputState: "pending",
          activity: { state: "idle", inputUnread: false },
          recipient: { sessionID: target.id, agentID: "principal", verification: "loaded" },
        })
        expect(yield* made.facts.attest(target.id as never)).toMatchObject({
          sessionID: target.id,
          projectID: target.projectID,
          agentID: "principal",
          scope: "selection",
        })
        const gone = "ses_000000000000FixtureGone001" as never
        expect(yield* made.facts.describe(gone)).toMatchObject({ activity: null, recipient: { agentID: null } })
        expect(yield* made.facts.attest(gone)).toEqual({ sessionID: gone, projectID: "", scope: "selection" })
      }),
    ),
)
