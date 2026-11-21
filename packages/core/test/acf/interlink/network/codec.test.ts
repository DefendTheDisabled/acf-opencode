// ACF: CP-ocp-114 (structural codecs, hostile framing and full-wrapper byte budgets).
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import type { InterlinkNetworkContract } from "../../../../src/acf/interlink/network/contract.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { fixtureBodies, fixtures } from "./contract.fixtures.js"

const header = {
  format: 1 as const,
  requestID: "r".repeat(21) + "A",
  context: fixtures.fContext,
  from: fixtures.fA,
  to: fixtures.fB,
}
const frame = <T>(body: T): InterlinkNetworkContract.Frame<T> => ({ ...header, body })
const typeOnly = new Set(["local-own-identity", "ack", "own-opt-out", "own-revoked", "page", "query-local-unknown"])

function schemaFor(name: string): Schema.Codec<unknown> | null {
  if (name.startsWith("local-") || typeOnly.has(name)) return null
  if (name.startsWith("request-")) return InterlinkNetworkCodec.QueryRequest
  if (name.startsWith("answer-") || name === "unconfirmed-reconcile") return InterlinkNetworkCodec.QueryAnswer
  if (name === "cancel-no-reason") return InterlinkNetworkCodec.TaskState
  if (name.startsWith("cancel-") || name === "unconfirmed-cancel") return InterlinkNetworkCodec.CancelResult
  if (name.startsWith("recorded-")) return InterlinkNetworkCodec.RecordedResult
  if (["input", "start", "message-input"].includes(name)) return InterlinkNetworkCodec.InputResult
  if (name === "origin") return InterlinkNetworkCodec.OriginDecision
  if (["refusal", "tombstone-null", "closed-before-input", "unconfirmed-receipt"].includes(name))
    return InterlinkNetworkCodec.OriginalInputReceipt
  if (["created-time-unknown", "closed-input-unconfirmed", "unconfirmed-time-unknown"].includes(name))
    return InterlinkNetworkCodec.FinalDecision
  if (["reply", "unconfirmed-push-reply"].includes(name)) return InterlinkNetworkCodec.ItemReply
  if (name === "unconfirmed-push") return InterlinkNetworkCodec.DeliverAnswer
  if (name === "unconfirmed-decide") return InterlinkNetworkCodec.DecideBody
  if (["reverse", "unconfirmed-reverse"].includes(name)) return InterlinkNetworkCodec.ReverseAnswer
  if (name === "return") return InterlinkNetworkCodec.ReturnPayload
  if (["notice", "turn-failed-task", "turn-failed-message", "message-undeliverable"].includes(name))
    return InterlinkNetworkCodec.NoticePayload
  if (name === "per-id-reserved") return InterlinkNetworkCodec.PerTaskAnswer
  if (["pull", "collect-failure"].includes(name)) return InterlinkNetworkCodec.CollectAnswer
  if (name === "decide") return InterlinkNetworkCodec.DecideAnswer
  if (name === "ended") return InterlinkNetworkCodec.Ended
  if (name === "push") return InterlinkNetworkCodec.DeliverBody
  throw new Error(`Missing structural codec case: ${name}`)
}

describe("revision-8 codec conformance", () => {
  for (const entry of fixtureBodies) {
    const schema = schemaFor(entry.name)
    if (!schema) continue
    test(`retains every field of ${entry.name}`, () => {
      if (entry.name === "push") {
        expect<unknown>(InterlinkNetworkCodec.decode(schema, JSON.stringify(entry.body))).toEqual(entry.body)
        return
      }
      const encoded = InterlinkNetworkCodec.encode(schema, frame(entry.body))
      expect(InterlinkNetworkCodec.decode(schema, encoded, header)).toEqual(frame(entry.body))
    })
  }

  test("accounts explicitly for every structural fixture, including later and local-only bodies", () => {
    expect(fixtureBodies).toHaveLength(85)
    expect(fixtureBodies.filter((entry) => schemaFor(entry.name) !== null)).toHaveLength(58)
  })

  test.each([
    [InterlinkNetworkCodec.OriginDecision, { ...fixtures.fOrigin, decision: fixtures.fUnconfirmed }],
    [InterlinkNetworkCodec.ReceiverObservation, { type: "dispatch-off", failure: fixtures.fPublishFailure }],
    [
      InterlinkNetworkCodec.QueryPeerObservation,
      { type: "reserved", observation: "pending", decidedBy: { serviceID: fixtures.fB, component: "Fixture" } },
    ],
    [
      InterlinkNetworkCodec.CancelResult,
      { kind: "cancelled", at: fixtures.fAt, input: { kind: "notice-still-owed", inputState: "admitted" } },
    ],
    [
      InterlinkNetworkCodec.DeliverAnswer,
      {
        type: "unavailable",
        observation: {
          type: "reserved",
          observation: "pending",
          decidedBy: { serviceID: fixtures.fB, component: "Fixture" },
        },
      },
    ],
  ] satisfies [Schema.Codec<unknown>, unknown][])(
    "rejects confusable decision and local/wire variants",
    (schema, value) => {
      expect(() => InterlinkNetworkCodec.body(schema, value)).toThrow()
    },
  )

  test("optional native reasons remain absent and no reason text selects a variant", () => {
    expect(
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.TaskState, { state: "stopped", closedAt: fixtures.fAt }),
    ).not.toHaveProperty("reason")
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.TaskState, {
        state: "closed",
        closedAt: fixtures.fAt,
        reason: "no-return-tool",
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryRequest, {
        kind: "reconcile",
        ids: [fixtures.fT, fixtures.fT],
        return: true,
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryRequest, { kind: "list", after: null, limit: 101 }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryRequest, {
        kind: "lookup",
        sessionID: `${fixtures.fSession}_1`,
      }),
    ).toThrow()
  })
})

describe("bounded JSON and local operation framing", () => {
  test("large small-value arrays use the same strict scalar and duplicate-key rules", () => {
    const values = "[" + "0,".repeat(2_000_000) + "0]"
    const result = InterlinkNetworkCodec.parse(values)
    if (!Array.isArray(result)) throw new Error("Expected the parsed array")
    expect(result.length).toBe(2_000_001)
    expect(() => InterlinkNetworkCodec.parse(`{"key":${values},"\\u006bey":1}`)).toThrow()
  })
  test.each([
    '{"x":1,"x":2}',
    '{"x":1,"\\u0078":2}',
    '{"__proto__":{}}',
    '{"constructor":{}}',
    '{"prototype":{}}',
    '{"x":1,}',
    "/* comment */{}",
    "{}{}",
    "NaN",
    '{"x":9007199254740992}',
    '{"x":0.5}',
    '{"x":"\\ud800"}',
    "\ufeff{}",
    "[".repeat(33) + "0" + "]".repeat(33),
  ])("rejects hostile or ambiguous JSON: %s", (value) => {
    expect(() => InterlinkNetworkCodec.parse(value)).toThrow()
  })

  test("UTF-8 is fatal, braces inside strings do not consume depth, and depth 32 works", () => {
    expect(() => InterlinkNetworkCodec.parse(new Uint8Array([0xc0, 0xaf]))).toThrow()
    expect(InterlinkNetworkCodec.parse(JSON.stringify({ text: "[{}]".repeat(40) }))).toEqual({
      text: "[{}]".repeat(40),
    })
    expect(InterlinkNetworkCodec.parse("[".repeat(32) + "0" + "]".repeat(32))).toBeDefined()
    expect(() => InterlinkNetworkCodec.canonical({ value: undefined })).toThrow()
    expect(() => InterlinkNetworkCodec.canonical({ [Symbol("Fixture")]: 1 })).toThrow()
  })

  test("the complete actual frame may equal 4 MiB, but not exceed it by one byte", () => {
    const overhead = new TextEncoder().encode(JSON.stringify(frame(""))).byteLength
    const value = frame("a".repeat(InterlinkNetworkCodec.MAX_FRAME_BYTES - overhead))
    const bytes = InterlinkNetworkCodec.encode(Schema.String, value)
    expect(bytes.byteLength).toBe(InterlinkNetworkCodec.MAX_FRAME_BYTES)
    expect(InterlinkNetworkCodec.decode(Schema.String, bytes).body).toBe(value.body)
    expect(() => InterlinkNetworkCodec.encode(Schema.String, { ...value, body: value.body + "a" })).toThrow()
    expect(() =>
      InterlinkNetworkCodec.decode(Schema.String, new Uint8Array(InterlinkNetworkCodec.MAX_FRAME_BYTES + 1)),
    ).toThrow()
  })

  test("correlates the frame and offer but leaves actual item digest/content validation to K", () => {
    const value = frame({ offers: [fixtures.fOffer] })
    expect<unknown>(InterlinkNetworkCodec.decodeLocalRequest("deliver", JSON.stringify(value))).toEqual(value)
    expect(() =>
      InterlinkNetworkCodec.decode(InterlinkNetworkCodec.DeliverBody, JSON.stringify(value), {
        ...header,
        to: fixtures.fA,
      }),
    ).toThrow()
    const wrong = { ...fixtures.fOffer, attempt: { ...fixtures.fAttempt, itemID: fixtures.fU } }
    expect(() =>
      InterlinkNetworkCodec.decodeLocalRequest("deliver", JSON.stringify(frame({ offers: [wrong] }))),
    ).toThrow()
    const foreignHost = {
      ...fixtures.fOffer,
      frozen: {
        ...fixtures.fOffer.frozen,
        item: { ...fixtures.fTask, from: { ...fixtures.fTask.from, hostID: `host_${"b".repeat(51)}a` } },
      },
    }
    expect(() =>
      InterlinkNetworkCodec.decodeLocalRequest("deliver", JSON.stringify(frame({ offers: [foreignHost] }))),
    ).toThrow()
    expect(() =>
      InterlinkNetworkCodec.decodeLocalRequest(
        "query",
        JSON.stringify({ ...frame(fixtures.fRequests[0]), context: `net:net_${fixtures.fHash}` }),
      ),
    ).toThrow()
  })

  test.each(["localhost", "127.1", "2130706433", "0177.0.0.1", "0x7f000001", "[::1]", "127.0.0.1.", "%31%32%37.0.0.1"])(
    "rejects alternate loopback spelling before URL normalization: %s",
    (host) => {
      expect(() => InterlinkNetworkCodec.localEndpoint(`https://${host}:42501/peer/v1`)).toThrow()
    },
  )
  test("only the literal loopback road is supported", () => {
    expect(InterlinkNetworkCodec.localEndpoint("https://127.0.0.1:42501/peer/v1")).toEqual({
      url: "https://127.0.0.1:42501/peer/v1",
      hostname: "127.0.0.1",
      port: 42501,
    })
    for (const value of [
      "http://127.0.0.1:1/peer/v1",
      "https://user@127.0.0.1:1/peer/v1",
      "https://127.0.0.1:65536/peer/v1",
      "https://127.0.0.1:01/peer/v1",
      "https://127.0.0.1:1/peer/v1?x=1",
    ])
      expect(() => InterlinkNetworkCodec.localEndpoint(value)).toThrow()
  })
})

describe("canonical items and reconcile byte budgets", () => {
  test("session and catalog pages obey the requested count and use unique IDs", () => {
    const first = fixtures.fInput.recipient
    const second = { ...first, sessionID: first.sessionID.slice(0, -1) + "2" }
    const page: InterlinkNetworkContract.QueryPeerObservation = {
      type: "answer",
      answer: {
        kind: "list",
        at: fixtures.fAt,
        sessions: [first, second].map((descriptor) => ({
          descriptor,
          activity: { state: "idle", inputUnread: false },
        })),
        nextAfter: null,
      },
    }
    expect(InterlinkNetworkCodec.correlateQuery({ kind: "list", after: null, limit: 2 }, page)).toEqual(page)
    expect(() => InterlinkNetworkCodec.correlateQuery({ kind: "list", after: null, limit: 1 }, page)).toThrow()
    const catalog: InterlinkNetworkContract.QueryPeerObservation = {
      type: "answer",
      answer: {
        kind: "catalog",
        at: fixtures.fAt,
        projects: ["FixtureA", "FixtureB"].map((id) => ({
          id,
          label: id,
          startsAllowed: false,
          agents: { state: "unverified" },
        })),
        nextAfter: null,
      },
    }
    expect(InterlinkNetworkCodec.correlateQuery({ kind: "catalog", after: null, limit: 2 }, catalog)).toEqual(catalog)
    expect(() => InterlinkNetworkCodec.correlateQuery({ kind: "catalog", after: null, limit: 1 }, catalog)).toThrow()
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryAnswer, {
        kind: "list",
        at: fixtures.fAt,
        sessions: [first, first].map((descriptor) => ({ descriptor, activity: { state: "idle", inputUnread: false } })),
        nextAfter: null,
      }),
    ).toThrow()
    expect(() =>
      InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryAnswer, {
        kind: "catalog",
        at: fixtures.fAt,
        projects: ["same", "same"].map((id) => ({
          id,
          label: id,
          startsAllowed: false,
          agents: { state: "unverified" },
        })),
        nextAfter: null,
      }),
    ).toThrow()
  })

  test("K's checked helper verifies both the full frozen size and the actual item digest", () => {
    const valid = InterlinkNetworkCodec.freezeItem(fixtures.fTask)
    expect(InterlinkNetworkCodec.verifyFrozen(valid)).toBeUndefined()
    const digest = valid.digest.slice(0, -1) + (valid.digest.endsWith("a") ? "q" : "a")
    expect(() => InterlinkNetworkCodec.verifyFrozen({ ...valid, digest })).toThrow("digest")
    const overhead = new TextEncoder().encode(
      InterlinkNetworkCodec.canonical({ ...fixtures.fTask, payload: { ...fixtures.fTask.payload, text: "" } }),
    ).byteLength
    const large = {
      ...fixtures.fTask,
      payload: { ...fixtures.fTask.payload, text: "a".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES - overhead - 10) },
    }
    const oversized = { item: large, digest: InterlinkNetworkCodec.itemDigest(large) }
    expect(() => InterlinkNetworkCodec.verifyFrozen(oversized)).toThrow("frozen item")
  })
  test("lookup and session answers cannot substitute another native session", () => {
    const lookup: InterlinkNetworkContract.QueryPeerObservation = {
      type: "answer",
      answer: { kind: "lookup", at: fixtures.fAt, session: fixtures.fInput.recipient },
    }
    expect(InterlinkNetworkCodec.correlateQuery({ kind: "lookup", sessionID: fixtures.fSession }, lookup)).toEqual(
      lookup,
    )
    const other = fixtures.fSession.slice(0, -1) + "2"
    expect(() => InterlinkNetworkCodec.correlateQuery({ kind: "lookup", sessionID: other }, lookup)).toThrow(
      "Unrequested",
    )
    const snapshot: InterlinkNetworkContract.QueryPeerObservation = {
      type: "answer",
      answer: {
        kind: "session",
        at: fixtures.fAt,
        session: {
          descriptor: fixtures.fInput.recipient,
          activity: { state: "idle", inputUnread: false },
          lastActivity: null,
          openTasks: [],
          openTaskCount: 0,
          openTasksComplete: true,
        },
      },
    }
    expect(InterlinkNetworkCodec.correlateQuery({ kind: "session", sessionID: fixtures.fSession }, snapshot)).toEqual(
      snapshot,
    )
    expect(() => InterlinkNetworkCodec.correlateQuery({ kind: "session", sessionID: other }, snapshot)).toThrow(
      "Unrequested",
    )
  })
  test("JCS uses UTF-16 key order, rejects non-JSON numbers and fixes a detached frozen item", () => {
    expect(InterlinkNetworkCodec.canonical({ "\u20ac": 1, "\r": 2, "\ufb33": 3, "\ud83d\ude00": 4 })).toBe(
      '{"\\r":2,"€":1,"😀":4,"דּ":3}',
    )
    expect(() => InterlinkNetworkCodec.canonical({ value: Infinity })).toThrow()
    const item = structuredClone(fixtures.fTask)
    const frozen = InterlinkNetworkCodec.freezeItem(item)
    item.payload.text = "changed after freezing"
    expect(frozen.item.payload).not.toEqual(item.payload)
    expect(frozen.digest).toBe(InterlinkNetworkCodec.itemDigest(frozen.item))
    expect(InterlinkNetworkCodec.itemDigest({ ...fixtures.fTask, resources: [] })).not.toBe(frozen.digest)
  })

  test("the 1 MiB bound includes the frozen wrapper and digest, not just the Item", () => {
    const overhead = new TextEncoder().encode(
      InterlinkNetworkCodec.canonical({
        item: { ...fixtures.fTask, payload: { ...fixtures.fTask.payload, text: "" } },
        digest: fixtures.fHash,
      }),
    ).byteLength
    const item = {
      ...fixtures.fTask,
      payload: { ...fixtures.fTask.payload, text: "a".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES - overhead) },
    }
    expect(
      new TextEncoder().encode(InterlinkNetworkCodec.canonical(InterlinkNetworkCodec.freezeItem(item))).byteLength,
    ).toBe(InterlinkNetworkCodec.MAX_ITEM_BYTES)
    expect(() =>
      InterlinkNetworkCodec.freezeItem({ ...item, payload: { ...item.payload, text: item.payload.text + "a" } }),
    ).toThrow()
  })

  const ids = Array.from({ length: 5 }, (_, index) => `msg_000000000000FixtureTask00${index}`)
  const request: InterlinkNetworkContract.ReconcileQuery = {
    kind: "reconcile",
    ids: [ids[0], ...ids.slice(1)],
    return: true,
  }
  const result = (id: string, text: string): InterlinkNetworkContract.PerTaskAnswer => ({
    type: "decided",
    id,
    receipt: { ...fixtures.fOrigin, itemID: id },
    observedAt: fixtures.fAt,
    task: {
      holderSessionID: fixtures.fSession,
      state: { state: "returned", closedAt: fixtures.fAt },
      inputState: "read",
      activity: null,
      outcomeDelivery: null,
      returnText: { type: "available", text, source: "holder-transcript" },
      measurement: null,
    },
  })

  test("largest legal recovered text fits; actual reverse wrappers stop a page and the remainder progresses", () => {
    const results = ids.map((id) => result(id, "a".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES - 4096)))
    const reverse = { exchangeID: "e".repeat(21) + "A", pageID: "p".repeat(21) + "A", binding: fixtures.fPair }
    const first = InterlinkNetworkCodec.reconcilePage({ request, results, at: fixtures.fAt, frame: header, reverse })
    expect(first.tasks.length).toBeGreaterThan(0)
    expect(first.tasks.length).toBeLessThan(5)
    const firstBytes = InterlinkNetworkCodec.encode(
      InterlinkNetworkCodec.ReverseAnswer,
      frame({ ...reverse, observation: { type: "answer", answer: first } }),
    )
    expect(firstBytes.byteLength).toBeLessThanOrEqual(InterlinkNetworkCodec.MAX_FRAME_BYTES)
    const remaining: InterlinkNetworkContract.ReconcileQuery = {
      ...request,
      ids: [first.remaining[0], ...first.remaining.slice(1)],
    }
    const second = InterlinkNetworkCodec.reconcilePage({
      request: remaining,
      results: results.filter((entry) => first.remaining.includes(entry.id)),
      at: fixtures.fAt,
      frame: header,
      reverse,
    })
    expect(second.remaining).toEqual([])
    expect(first.tasks.length + second.tasks.length).toBe(5)
    expect(InterlinkNetworkCodec.correlateQuery(request, { type: "answer", answer: first })).toBeDefined()
    expect(() =>
      InterlinkNetworkCodec.correlateQuery(request, { type: "answer", answer: { ...first, remaining: [] } }),
    ).toThrow()
  })

  test("oversize and unavailable IDs stay due without preventing later answers", () => {
    const tooLarge = result(ids[0], "\u0000".repeat(360000))
    const results: InterlinkNetworkContract.PerTaskAnswer[] = [
      tooLarge,
      { type: "no-record", id: ids[1], observedAt: fixtures.fAt },
    ]
    const short: InterlinkNetworkContract.ReconcileQuery = { ...request, ids: [ids[0], ids[1]] }
    const page = InterlinkNetworkCodec.reconcilePage({ request: short, results, at: fixtures.fAt, frame: header })
    expect(page.tasks[0]).toMatchObject({ type: "unavailable", code: "record-too-large" })
    expect(page.remaining).toEqual([ids[0]])
    expect(InterlinkNetworkCodec.correlateQuery(short, { type: "answer", answer: page })).toBeDefined()
    expect(() =>
      InterlinkNetworkCodec.correlateQuery(short, {
        type: "answer",
        answer: { ...page, tasks: [page.tasks[1], page.tasks[1]] },
      }),
    ).toThrow()
  })

  test("the incoming per-ID bound counts actual escaped bytes, not a smaller reserialization", () => {
    const value = frame({
      type: "answer",
      answer: { kind: "task", at: fixtures.fAt, task: result(ids[0], "a".repeat(350000)) },
    })
    const raw = JSON.stringify(value).replace("a".repeat(350000), "\\u0061".repeat(350000))
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThan(InterlinkNetworkCodec.MAX_FRAME_BYTES)
    expect(() => InterlinkNetworkCodec.decode(InterlinkNetworkCodec.QueryPeerObservation, raw)).toThrow(
      "received byte bound",
    )
    expect<unknown>(
      InterlinkNetworkCodec.decode(InterlinkNetworkCodec.QueryPeerObservation, JSON.stringify(value)),
    ).toEqual(value)
  })
})

describe("shared scalar and fixed store-bound reuse", () => {
  test("Stamp encodes real epoch milliseconds without a missing-time convention", () => {
    expect(InterlinkNetworkCodec.stamp(0)).toBe("1970-01-01T00:00:00.000Z")
    expect(InterlinkNetworkCodec.stamp(-1)).toBe("1969-12-31T23:59:59.999Z")
    expect(InterlinkNetworkCodec.stamp(946684800123)).toBe("2000-01-01T00:00:00.123Z")
  })

  test.each([NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER, 253402300800000])(
    "Stamp refuses noncanonical or unrepresentable milliseconds: %s",
    (value) => expect(() => InterlinkNetworkCodec.stamp(value)).toThrow(InterlinkNetworkCodec.CodecError),
  )

  test("the store can use a fixed 8 MiB parser budget without widening a frame", () => {
    const raw = JSON.stringify(frame({ fixture: "x".repeat(InterlinkNetworkCodec.MAX_FRAME_BYTES) }))
    expect(InterlinkNetworkCodec.parse(raw, 8 * 1024 * 1024)).toEqual(JSON.parse(raw))
    expect(() => InterlinkNetworkCodec.decode(Schema.Unknown, raw)).toThrow("byte bound")
    expect(() => InterlinkNetworkCodec.parse(raw, raw.length - 1)).toThrow("byte bound")
    expect(() => InterlinkNetworkCodec.parse("{}", 0)).toThrow("Invalid JSON byte bound")
  })
})
