// ACF: CP-ocp-113 slice 4 (K 4.4, 8.1, 8.2; CP-ocp-113 4 item 13). B's `query`: party-gated `task` and `reconcile`
// by the asking service's receipt key (K-FI-M5a, B's side), the seal as the only write (K-FI-NH6), the return's
// text, and `lookup`, `session` and `list` from B's own state without building a cold project; `catalog` has no 1a
// caller and is refused. Synthetic IDs in N's shapes only.
import { expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type {
  AuthenticatedMember,
  PerTaskAnswer,
  QueryPeerObservation,
  ReturnPayload,
} from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerItems } from "@opencode/core/acf/interlink/peer/items"
import { InterlinkPeerQuery } from "@opencode/core/acf/interlink/peer/query"
import { InterlinkPeerRecords } from "@opencode/core/acf/interlink/peer/records"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { location, step, withDir } from "../harness"
import { fixtureBodies, fixtures } from "../network/contract.fixtures"
import { located } from "./harness"
import {
  A,
  B,
  CALLER,
  CONTEXT,
  HOST,
  decision,
  holder,
  member,
  offer,
  receiptOf,
  setup,
  task,
} from "./receive.fixtures"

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
  "`reconcile`'s remaining follows N's correlation rule (slice 8): an `unavailable` entry stays due with the IDs past the page; an all-available page is unchanged",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup("linked", { peer: { reconcilePage: 2 } })
        const { id } = yield* accepted(dir, made)
        const unseen = SessionMessage.ID.create()
        const later = SessionMessage.ID.create()
        const request = { kind: "reconcile", ids: [id, unseen, later], return: false } as never
        // All available: the IDs past the page, as before; the page correlates.
        const observation = yield* made.queryPart.query(member, CONTEXT, request)
        InterlinkNetworkCodec.correlateQuery(request, observation)
        const page = answered(observation) as { at: string; tasks: PerTaskAnswer[]; remaining: string[] }
        expect(page.tasks.map((task) => task.type)).toEqual(["decided", "no-record"])
        expect(page.remaining).toEqual([later])
        // An `unavailable` entry in the page stays due, in request order, and the page still correlates.
        const tasks: PerTaskAnswer[] = [
          { type: "unavailable", id: id as never, code: "record-too-large", observedAt: page.at as never },
          page.tasks[1]!,
        ]
        const remaining = InterlinkPeerQuery.remainingOf([id, unseen, later] as never, tasks)
        expect(remaining).toEqual([id, later])
        const withEntry = (value: readonly string[]): QueryPeerObservation => ({
          type: "answer",
          answer: { kind: "reconcile", at: page.at as never, tasks, remaining: value as never },
        })
        InterlinkNetworkCodec.correlateQuery(request, withEntry(remaining))
        // The count-only page's remaining leaves that entry out: N's correlation refuses it.
        expect(() => InterlinkNetworkCodec.correlateQuery(request, withEntry([later]))).toThrow(
          "Uncorrelated reconcile page",
        )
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
  "K-T-RETURNBYTES (slice 8, the guard-fitness review's finding 5): a return's text is bounded as N's codec bounds it, in UTF-8 bytes and by the whole per-ID answer; a frozen return is always recovered, a legacy one too large for the wire is unavailable, and one the wire cannot carry (a lone surrogate) is unavailable as malformed",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const db = made.base.db
        const { target, id } = yield* accepted(dir, made)
        yield* db
          .update(Rows)
          .set({ state: "returned", time_closed: Date.now() })
          .where(eq(Rows.id, id as never))
          .run()
          .pipe(Effect.orDie)
        const returnBody = fixtureBodies.find((entry) => entry.name === "return")!.body as ReturnPayload
        /** Asks for the return's text; the answer must pass N's own codec (its UTF-8 and per-ID byte bounds). */
        const ask = Effect.fnUntraced(function* () {
          const observation = yield* made.queryPart.query(member, CONTEXT, {
            kind: "task",
            id: id as never,
            return: true,
          })
          InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryPeerObservation, observation)
          const found = answered(observation) as { task: { task: { returnText: Record<string, unknown> } } }
          return found.task.task.returnText
        })
        /** The holder's return, frozen through K's own builder and N's codec, kept by K's own outbox writer. */
        const frozenReturn = Effect.fnUntraced(function* (text: string) {
          const returnID = SessionMessage.ID.create()
          const item = InterlinkPeerItems.build(
            {
              id: returnID,
              context: CONTEXT,
              from: { hostID: HOST, serviceID: B, sessionID: target.id as never },
              to: { hostID: HOST, serviceID: A, sessionID: CALLER as never },
              sentAt: fixtures.fAt,
              expiresAt: fixtures.fExpires,
            },
            { sessionID: target.id as never, projectID: "p", scope: "authorship" },
            { kind: "return", payload: { ...returnBody, taskID: id as never, text } },
          )
          const frozen = InterlinkPeerItems.freeze(item)
          if (frozen.type !== "frozen") throw new Error("the fixture return did not freeze")
          yield* db
            .delete(Out)
            .where(eq(Out.task, id as never))
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(Out)
            .values({
              ...InterlinkPeerRecords.outValues({
                frozen: frozen.frozen,
                task: id as never,
                key: "return",
                context: CONTEXT,
                epoch: 1,
                peer: { service: A, host: HOST, session: CALLER },
                local: target.id as never,
                expires: Date.now() + 86_400_000,
                at: Date.now(),
              }),
            })
            .run()
            .pipe(Effect.orDie)
        })
        /** A legacy return: no frozen item kept, the text only in the holder's own `interlink` call, as native stores it. */
        const legacyReturn = Effect.fnUntraced(function* (text: string) {
          const bus = yield* Bus.Service
          const assistantMessageID = yield* step(target.id, "principal")
          const call = { sessionID: target.id, assistantMessageID, id: `call_return_${text.length}` }
          yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name: "interlink" })
          yield* bus.publish(SessionEvent.Tool.Called, {
            ...call,
            input: { kind: "return", prompt: text },
            executed: true,
          })
          yield* db
            .update(Out)
            .set({ payload: null, local_message: assistantMessageID, local_call: call.id })
            .where(eq(Out.task, id as never))
            .run()
            .pipe(Effect.orDie)
        })

        // A legal return just over a million ASCII characters: frozen within the item bound, so always recovered.
        const ascii = "x".repeat(1_000_001)
        yield* frozenReturn(ascii)
        const recovered = yield* ask()
        expect(recovered).toMatchObject({ type: "available", source: "outbox" })
        expect((recovered.text as string).length).toBe(1_000_001)
        // Multibyte: about 1.04 MB of UTF-8 in half as many characters, still within the item bound.
        const accented = "é".repeat(520_000)
        expect(new TextEncoder().encode(accented).byteLength).toBeLessThanOrEqual(InterlinkNetworkCodec.MAX_ITEM_BYTES)
        yield* frozenReturn(accented)
        expect(yield* ask()).toEqual({ type: "available", text: accented, source: "outbox" })
        // The legacy text within both bounds is recovered from the holder's call.
        yield* frozenReturn("kept")
        yield* legacyReturn("the holder's answer")
        expect(yield* ask()).toEqual({ type: "available", text: "the holder's answer", source: "holder-transcript" })
        // Over the item bound in UTF-8 though under a million characters: unavailable, not a frame N would refuse.
        yield* frozenReturn("kept")
        yield* legacyReturn("€".repeat(400_000))
        expect(yield* ask()).toEqual({ type: "unavailable", code: "oversize" })
        // Within the item bound in UTF-8, but escaped past the per-ID bound by the encoder: unavailable.
        const escaped = "\u0001".repeat(400_000)
        expect(new TextEncoder().encode(escaped).byteLength).toBeLessThan(InterlinkNetworkCodec.MAX_ITEM_BYTES)
        yield* frozenReturn("kept")
        yield* legacyReturn(escaped)
        expect(yield* ask()).toEqual({ type: "unavailable", code: "oversize" })
        // Genuinely over the item bound: unavailable.
        yield* frozenReturn("kept")
        yield* legacyReturn("x".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES + 1))
        expect(yield* ask()).toEqual({ type: "unavailable", code: "oversize" })
        // A holder's text with a lone surrogate, which N's codec cannot carry: typed `malformed`, the rest kept.
        yield* frozenReturn("kept")
        yield* legacyReturn("the holder's \uD800 answer")
        const malformed = yield* made.queryPart.query(member, CONTEXT, { kind: "task", id: id as never, return: true })
        InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryPeerObservation, malformed)
        expect((answered(malformed) as { task: { task: Record<string, unknown> } }).task.task).toMatchObject({
          holderSessionID: target.id,
          returnText: { type: "unavailable", code: "malformed" },
        })
        // Valid text beyond the basic plane (a surrogate pair), and other multibyte text: available.
        const astral = "the holder's \u{1F600} answer"
        yield* frozenReturn("kept")
        yield* legacyReturn(astral)
        expect(yield* ask()).toEqual({ type: "available", text: astral, source: "holder-transcript" })
        yield* frozenReturn("kept")
        yield* legacyReturn("réponse 回答")
        expect(yield* ask()).toEqual({ type: "available", text: "réponse 回答", source: "holder-transcript" })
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
