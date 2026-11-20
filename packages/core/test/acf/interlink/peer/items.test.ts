// ACF: CP-ocp-113 slices 2 and 4 (K 2.3, 3.2, 5.2; CP-ocp-113 3.2): K's items. K-T-CAUSES (with `inputUnread`),
// K-T-1MIB at the freeze and N's check of a received item through N-01's codec, `createdAt`, the origin decision, and
// K-T-CORPUS's content leg over N-01's corpus.
import { describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import type {
  Item,
  NoticePayload,
  OriginDecision,
  ReturnPayload,
  SessionAttestation,
} from "@opencode/core/acf/interlink/network/contract"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import { InterlinkPeerItems } from "@opencode/core/acf/interlink/peer/items"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { tempGlobalLayer } from "../../../fixture/global"
import { testEffect } from "../../../lib/effect"
import { fixtureBodies, fixtures } from "../network/contract.fixtures"

const stamp: InterlinkPeerItems.Stamp = (ms) => `stamp:${ms}`

const envelope: InterlinkPeerItems.Envelope = {
  id: fixtures.fT,
  context: fixtures.fContext,
  from: { hostID: fixtures.fHost, serviceID: fixtures.fA, sessionID: fixtures.fSession },
  to: { hostID: fixtures.fHost, serviceID: fixtures.fB, sessionID: fixtures.fSession },
  sentAt: fixtures.fAt,
  expiresAt: fixtures.fExpires,
}
const attestation: SessionAttestation = { sessionID: fixtures.fSession, projectID: "p", scope: "authorship" }
const origin = fixtures.fOrigin as OriginDecision
const body = (name: string) => fixtureBodies.find((entry) => entry.name === name)!.body

describe("building items (K 2.3)", () => {
  test("new reach carries its authorized resources; citations and settlements carry none", () => {
    const resources = { resources: ["principal"] }
    const task = InterlinkPeerItems.build(
      envelope,
      attestation,
      { kind: "task", payload: { text: "t", delivery: "queue" } },
      resources,
    )
    const plain = InterlinkPeerItems.build(
      envelope,
      attestation,
      { kind: "message", payload: { type: "plain", text: "m", delivery: "queue" } },
      resources,
    )
    const citing = InterlinkPeerItems.build(
      envelope,
      attestation,
      { kind: "message", payload: { type: "caller-citation", taskID: fixtures.fT, text: "m", delivery: "queue" } },
      resources,
    )
    const returned = InterlinkPeerItems.build(
      envelope,
      attestation,
      { kind: "return", payload: body("return") as ReturnPayload },
      resources,
    )
    const cancel = InterlinkPeerItems.build(
      envelope,
      attestation,
      { kind: "cancel", payload: { targetItemID: fixtures.fT, targetKind: "task", reason: "stop" } },
      resources,
    )
    expect(task.resources).toEqual(["principal"])
    expect(plain.resources).toEqual(["principal"])
    for (const settlement of [citing, returned, cancel]) expect(settlement.resources).toEqual([])
    expect(task.format).toBe(1)
    expect("pairReset" in task).toBe(false)
    expect(
      InterlinkPeerItems.build(
        envelope,
        attestation,
        { kind: "task", payload: { text: "t", delivery: "queue" } },
        {
          pairReset: fixtures.fAt,
        },
      ),
    ).toMatchObject({ pairReset: fixtures.fAt })
  })

  // The bound is on the canonical **full** frozen item (N-01's `freezeItem`), never on the Item's bytes alone.
  const sized = (text: string) =>
    InterlinkPeerItems.build(envelope, attestation, { kind: "task", payload: { text, delivery: "queue" } })
  const overhead = new TextEncoder().encode(
    InterlinkNetworkCodec.canonical({ item: sized(""), digest: "x".repeat(52) }),
  ).byteLength
  const limit = InterlinkPeerItems.ITEM_LIMIT

  test("K-T-1MIB: a frozen item just over the bound is not frozen; one at it is, with N's digest", () => {
    const at = sized("x".repeat(limit - overhead))
    const under = InterlinkPeerItems.freeze(at)
    expect(under.type).toBe("frozen")
    if (under.type === "frozen") expect(under.frozen.digest).toBe(InterlinkNetworkCodec.itemDigest(at))
    // The Item alone is within the bound here; only the full frozen item is over it.
    const item = sized("x".repeat(limit - overhead + 1))
    expect(new TextEncoder().encode(InterlinkNetworkCodec.canonical(item)).byteLength).toBeLessThan(limit)
    expect(InterlinkPeerItems.freeze(item)).toEqual({ type: "too-large", limit })
  })

  test("verify: N's check of a received frozen item, a tampered digest and the full-item bound", () => {
    const frozen = InterlinkNetworkCodec.freezeItem(sized("hello"))
    expect(InterlinkPeerItems.verify(frozen)).toBe("ok")
    expect(InterlinkPeerItems.verify({ ...frozen, digest: InterlinkNetworkCodec.itemDigest(sized("other")) })).toBe(
      "malformed",
    )
    const item = sized("x".repeat(limit - overhead + 1))
    expect(InterlinkPeerItems.verify({ item, digest: InterlinkNetworkCodec.itemDigest(item) })).toBe("too-large")
  })
})

describe("K-T-CAUSES (CP-ocp-113 3.2)", () => {
  const state = (value: { state: InterlinkSql.TaskState | null; reason?: string | null }) =>
    InterlinkPeerItems.taskState({ state: value.state, reason: value.reason ?? null, time_closed: 5 }, stamp)

  test("every native close maps to its typed cause; caller cancels and Stops carry no reason", () => {
    expect(state({ state: "closed", reason: "no return tool" })).toEqual({
      state: "closed",
      closedAt: "stamp:5",
      cause: "no-return-tool",
      reason: "no return tool",
    })
    expect(state({ state: "closed", reason: "undo" })).toMatchObject({ cause: "undo" })
    expect(state({ state: "closed", reason: "deleted" })).toMatchObject({ cause: "deleted" })
    expect(state({ state: "closed", reason: "undeliverable" })).toMatchObject({ cause: "undeliverable" })
    expect(state({ state: "closed", reason: "something new" })).toMatchObject({
      cause: "other",
      reason: "something new",
    })
    expect(state({ state: "cancelled" })).toEqual({ state: "cancelled", closedAt: "stamp:5", cause: "caller-cancel" })
    expect(state({ state: "cancelled", reason: InterlinkPeerScope.WITHDRAWN_BY_USER })).toMatchObject({
      cause: "user-withdrawal",
    })
    expect(state({ state: "cancelled", reason: InterlinkPeerScope.RELATIONSHIP_ENDED })).toMatchObject({
      cause: "relationship-ended",
    })
    expect(state({ state: "cancelled", reason: "caller deleted" })).toMatchObject({ cause: "other" })
    expect(state({ state: "stopped" })).toEqual({ state: "stopped", closedAt: "stamp:5" })
    expect(state({ state: "returned" })).toEqual({ state: "returned", closedAt: "stamp:5" })
    expect(state({ state: "open" })).toEqual({ state: "open" })
  })

  test("every native undeliverable reason maps to its message cause; any other is `other`, kept", () => {
    expect(InterlinkPeerItems.undeliverableCause("deleted")).toEqual({ cause: "recipient-deleted" })
    expect(InterlinkPeerItems.undeliverableCause("no stored input")).toEqual({ cause: "input-missing" })
    expect(InterlinkPeerItems.undeliverableCause("conflicting input")).toEqual({ cause: "input-conflict" })
    expect(InterlinkPeerItems.undeliverableCause("the first prompt failed")).toEqual({
      cause: "other",
      reason: "the first prompt failed",
    })
  })

  test("`createdAt`: not created, created with no time (`0`, reported null), created at a time", () => {
    expect(InterlinkPeerItems.createdAt({ created_at: null }, stamp)).toBeUndefined()
    expect(InterlinkPeerItems.createdAt({ created_at: 0 }, stamp)).toBeNull()
    expect(InterlinkPeerItems.createdAt({ created_at: 9 }, stamp)).toBe("stamp:9")
  })

  const it = testEffect(Database.layer().pipe(Layer.provide(tempGlobalLayer)))
  it.live("`inputUnread` counts only Interlink input admitted and not yet read, for that session", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* InterlinkSql.ensure(db)
      const row = (id: string, recipient: string, admitted: InterlinkSql.Admitted) =>
        db
          .insert(InterlinkSql.InterlinkTable)
          .values({
            id: id as SessionMessage.ID,
            schema_version: 1,
            kind: "message",
            recipient_session: recipient as Session.ID,
            created: false,
            admitted,
            followups: 0,
            time_created: 1,
          })
          .run()
          .pipe(Effect.orDie)
      const unread = (session: string) => InterlinkPeerItems.inputUnread(db, session)
      yield* row("msg_fixture_read", "ses_fixture_a", "read")
      yield* row("msg_fixture_pending", "ses_fixture_a", "pending")
      expect(yield* unread("ses_fixture_a")).toBe(false)
      yield* row("msg_fixture_admitted", "ses_fixture_b", "admitted")
      expect(yield* unread("ses_fixture_a")).toBe(false)
      expect(yield* unread("ses_fixture_b")).toBe(true)
      yield* db.run(sql.raw("UPDATE _acf_interlink SET admitted = 'read' WHERE id = 'msg_fixture_admitted'"))
      expect(yield* unread("ses_fixture_b")).toBe(false)
    }),
  )
})

describe("the origin decision (K 5.2)", () => {
  const receipt = {
    id: fixtures.fT,
    kind: "task",
    digest: fixtures.fHash,
    decision: "accepted",
    result: fixtures.fInput,
  }

  test("only an accepted input receipt, with a result of its kind, is proof", () => {
    expect(InterlinkPeerItems.originDecision(receipt)).toEqual(origin)
    expect(InterlinkPeerItems.originDecision({ ...receipt, decision: "pending" })).toBeUndefined()
    expect(InterlinkPeerItems.originDecision({ ...receipt, decision: "closed-before-input" })).toBeUndefined()
    expect(InterlinkPeerItems.originDecision({ ...receipt, kind: "start" })).toBeUndefined()
    expect(InterlinkPeerItems.originDecision({ ...receipt, kind: "cancel" })).toBeUndefined()
    expect(InterlinkPeerItems.originDecision({ ...receipt, digest: null })).toBeUndefined()
  })
})

describe("K-T-CORPUS, the content leg (N 16.5)", () => {
  const settle = (kind: "return" | "notice", payload: unknown): Item =>
    ({ ...fixtures.fTask, kind, resources: [], payload }) as unknown as Item

  test("N's positive bodies pass K's content rules", () => {
    expect(InterlinkPeerItems.check(fixtures.fTask as Item)).toBeUndefined()
    expect(InterlinkPeerItems.check(settle("return", body("return")))).toBeUndefined()
    for (const name of ["notice", "turn-failed-task", "turn-failed-message", "message-undeliverable"])
      expect({ name, broken: InterlinkPeerItems.check(settle("notice", body(name))) }).toEqual({
        name,
        broken: undefined,
      })
  })

  test("content N's types cannot see is refused (K's own negatives)", () => {
    const ret = body("return") as ReturnPayload
    const notice = body("notice") as NoticePayload
    const undelivered = body("message-undeliverable") as NoticePayload
    const cases: [string, Item][] = [
      ["return citing another task", settle("return", { ...ret, taskID: fixtures.fU })],
      [
        "return from a cancelled task",
        settle("return", {
          ...ret,
          sourceState: { state: "cancelled", closedAt: fixtures.fAt, cause: "caller-cancel" },
        }),
      ],
      [
        "close notice whose source was not open",
        settle("notice", { ...notice, sourceState: { state: "stopped", closedAt: fixtures.fAt } }),
      ],
      ["message notice carrying a task's receipt", settle("notice", { ...undelivered, originDecision: origin })],
      ["a settlement carrying resources", { ...settle("return", ret), resources: ["principal"] } as Item],
    ]
    for (const [name, item] of cases)
      expect({ name, broken: InterlinkPeerItems.check(item) !== undefined }).toEqual({ name, broken: true })
  })

  test("corpus negatives whose content K reads are refused: a non-accepted decision is not origin proof", () => {
    const ret = body("return") as ReturnPayload
    for (const decision of [fixtures.fBefore, fixtures.fUnconfirmed])
      expect(
        InterlinkPeerItems.check(settle("return", { ...ret, originDecision: { ...origin, decision } })),
      ).toBeDefined()
  })
})
