// ACF: CP-ocp-114 (N-06 transport). Real sockets and certificates under the real clock; K is a local test double.
import { describe, expect, test } from "bun:test"
import { Clock, Context, Deferred, Effect, Fiber, Logger } from "effect"
import { once } from "node:events"
import { readdirSync } from "node:fs"
import type { Http2SecureServer } from "node:http2"
import { createServer } from "node:net"
import type { Socket } from "node:net"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { advance } from "../../../lib/clock.js"
import { it } from "../../../lib/effect.js"
import { InterlinkNetworkProtocol } from "../../../../src/acf/interlink/network/protocol.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkSetup } from "../../../../src/acf/interlink/network/setup.js"
import type { WorkControls } from "../../../../src/acf/interlink/network/store-address-job.js"
import type { Busy, PerTaskAnswer, QueryRequest } from "../../../../src/acf/interlink/network/contract.js"
import { fixtures } from "./contract.fixtures.js"
import { material } from "./identity.fixtures.js"
import { holder } from "./store.fixtures.js"
import {
  accepts,
  answer,
  authority,
  client,
  closed,
  contact,
  credentialsOf,
  deliverFrame,
  end,
  frozenMessage,
  helloFrame,
  homes,
  id,
  observation,
  open,
  pair,
  point,
  portOf,
  probe,
  reselect,
  reverse,
  revive,
  run,
  snapshot,
  stall,
  stop,
  stub,
  until,
} from "./transport.fixtures.js"
import type { Homes, Tamper } from "./transport.fixtures.js"

async function withHomes(body: (h: Homes) => Promise<void>, options: Parameters<typeof homes>[1] = {}) {
  await using root = await tmpdir("peer-transport-")
  const h = await homes(root.path, options)
  try {
    await body(h)
  } finally {
    await h.close()
  }
}

const push = (h: Homes) =>
  run(
    h.a.transport.deliver(
      h.f.context,
      h.b.material.serviceID,
      frozenMessage(h, h.a.material, h.b.material),
      pair(h),
      "7",
    ),
  )
const pushBack = (h: Homes) =>
  run(
    h.b.transport.deliver(
      h.f.context,
      h.a.material.serviceID,
      frozenMessage(h, h.b.material, h.a.material),
      reverse(pair(h)),
      "1",
    ),
  )
const portOfB = async (h: Homes) => portOf((await contact(h.a, h.b.material, h.f.context)).endpoints[0])

describe("same-host peer transport", () => {
  test("two homes authenticate each other and carry K's decision unchanged", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const frozen = frozenMessage(h, h.a.material, h.b.material)
      const result = await run(h.a.transport.deliver(h.f.context, h.b.material.serviceID, frozen, pair(h), "7"))
      expect(result).toEqual(observation(h.b.material.serviceID))
      expect(h.b.received).toHaveLength(1)
      const call = h.b.received[0]
      expect(call.attempt).toEqual({
        context: h.f.context,
        originServiceID: h.a.material.serviceID,
        destinationServiceID: h.b.material.serviceID,
        itemID: frozen.item.id,
        digest: frozen.digest,
        claim: "7",
        binding: pair(h),
      })
      expect(call.frozen).toEqual(frozen)
      // The seven member fields come from the actual certificate and the current registry, never from a header or the hello body.
      expect(call.member).toEqual({
        hostID: h.f.a.hostID,
        serviceID: h.a.material.serviceID,
        profile: "local-1a-v1",
        contextID: h.f.context,
        admission: pair(h).origin,
        ownAdmission: pair(h).destination,
        viewRevision: expect.any(String),
      })
      expect(Object.isFrozen(call.member)).toBe(true)
      expect(h.a.received).toHaveLength(0)
      expect(h.a.transport.attemptDeadline).toBe(10_000)
    }))

  test("a query is answered by K, and an answer that does not match its request is never an observation", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const request: QueryRequest = { kind: "lookup", sessionID: "ses_000000000000FixtureSess001" }
      expect(await run(h.a.transport.query(h.f.context, h.b.material.serviceID, request))).toEqual(answer)
      expect(h.b.queried).toHaveLength(1)
      expect(h.b.queried[0].request).toEqual(request)
      expect(h.b.queried[0].context).toBe(h.f.context)
      h.b.behaviour.query = () =>
        Effect.succeed({
          type: "answer",
          answer: { kind: "list", at: "2031-01-01T00:00:00Z", sessions: [], nextAfter: null },
        })
      expect(await run(h.a.transport.query(h.f.context, h.b.material.serviceID, request))).toMatchObject({
        type: "unknown",
      })
    }))

  test("a reconcile reply is paged to one frame: returns that each fit but together overflow continue in remaining", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const ids = Array.from({ length: 5 }, (_, index) => `msg_000000000000FixtureTask00${index}`)
      const request: QueryRequest = { kind: "reconcile", ids: [ids[0]!, ...ids.slice(1)], return: true }
      const result = (id: string, text: string): PerTaskAnswer => ({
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
      const reply = (tasks: PerTaskAnswer[]) => () =>
        Effect.succeed({
          type: "answer" as const,
          answer: { kind: "reconcile" as const, at: fixtures.fAt, tasks, remaining: [] },
        })
      // Five returns, each well under the per-result bound, that together exceed one frame.
      const large = ids.map((id) => result(id, "a".repeat(InterlinkNetworkCodec.MAX_ITEM_BYTES - 4096)))
      h.b.behaviour.query = reply(large)
      const paged = await run(h.a.transport.query(h.f.context, h.b.material.serviceID, request))
      if (paged.type !== "answer" || paged.answer.kind !== "reconcile") throw new Error(`Not paged: ${paged.type}`)
      expect(paged.answer.tasks.length).toBeGreaterThan(0)
      expect(paged.answer.tasks.length).toBeLessThan(5)
      expect(paged.answer.tasks).toEqual(large.slice(0, paged.answer.tasks.length))
      expect(paged.answer.remaining).toEqual(ids.slice(paged.answer.tasks.length))
      // Opposite: a set under the budget is one frame carrying every result, exactly as K answered it.
      const small = ids.map((id) => result(id, "fixture return"))
      h.b.behaviour.query = reply(small)
      expect(await run(h.a.transport.query(h.f.context, h.b.material.serviceID, request))).toEqual({
        type: "answer",
        answer: { kind: "reconcile", at: fixtures.fAt, tasks: small, remaining: [] },
      })
      // An unavailable result stays due, as the asker's correlation requires, whatever continuation K computed.
      const unread: PerTaskAnswer = { type: "unavailable", id: ids[1]!, code: "read-failed", observedAt: fixtures.fAt }
      const mixed = [small[0]!, unread, ...small.slice(2)]
      h.b.behaviour.query = reply(mixed)
      expect(await run(h.a.transport.query(h.f.context, h.b.material.serviceID, request))).toEqual({
        type: "answer",
        answer: { kind: "reconcile", at: fixtures.fAt, tasks: mixed, remaining: [ids[1]] },
      })
    }))

  test("peers outside the pinned CA, without a certificate, on TLS 1.2 or without h2 never reach K and never stop the listener", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const port = await portOfB(h)
      const trust = authority(h.f.a)
      const foreign = await material({ validity: h.validity })
      expect(await probe(port, trust, credentialsOf(foreign))).toBeUndefined()
      expect(await probe(port, trust, undefined)).toBeUndefined()
      expect(
        await probe(port, trust, credentialsOf(h.f.a), { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }),
      ).toBeUndefined()
      expect(await probe(port, trust, credentialsOf(h.f.a), { ALPNProtocols: ["http/1.1"] })).toBeUndefined()
      expect(h.b.received).toHaveLength(0)
      expect(h.b.queried).toHaveLength(0)
      expect(h.b.events).toEqual([])
      expect(h.b.transport.dispatchState()).toEqual({ type: "open" })
      expect(await push(h)).toEqual(observation(h.b.material.serviceID))
    }))

  test("unknown paths, other methods and general credentials are not routed anywhere", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
      try {
        expect((await raw.request("GET", "/peer/v1/hello")).status).toBe(404)
        expect((await raw.request("POST", "/peer/v1/pull", new Uint8Array())).status).toBe(404)
        expect((await raw.request("POST", "/peer/v1/deliver?x=1", new Uint8Array())).status).toBe(404)
        const general = { authorization: "Basic dXNlcjpwYXNzd29yZA==" }
        expect((await raw.request("POST", "/api/session", new Uint8Array(), general)).status).toBe(404)
      } finally {
        raw.close()
      }
      expect(h.b.received).toHaveLength(0)
      expect(h.b.queried).toHaveLength(0)
    }))

  test("a reused connection is re-authorized against the current registry on every request", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
      try {
        const frame = deliverFrame(h, { from: h.a.material, to: h.b.material })
        const send = () => raw.request("POST", "/peer/v1/deliver", frame, { expect: "100-continue" })
        expect(await send()).toMatchObject({ status: 200, continued: true })
        end(h, h.a.material)
        // The TLS session is unchanged, but the grant behind it has ended.
        expect(await send()).toMatchObject({ status: 403, continued: false })
      } finally {
        raw.close()
      }
      expect(h.b.received).toHaveLength(1)
      expect(h.b.events).toContainEqual(
        expect.objectContaining({
          serviceID: h.f.a.serviceID,
          type: "membership-changed",
          value: expect.objectContaining({ type: "ended" }),
        }),
      )
    }))

  test("frames that are oversize, malformed or claim another sender or host are refused before K", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
      const elsewhere = "host_" + "b".repeat(51) + "a"
      try {
        expect((await raw.request("POST", "/peer/v1/deliver", new Uint8Array(4 * 1024 * 1024 + 1))).status).toBe(413)
        expect((await raw.request("POST", "/peer/v1/hello", Buffer.from("not json"))).status).toBe(400)
        const sender = deliverFrame(h, { from: h.b.material, to: h.a.material })
        expect((await raw.request("POST", "/peer/v1/deliver", sender)).status).toBe(403)
        const foreign = deliverFrame(h, { from: h.a.material, to: h.b.material, hostID: elsewhere })
        expect((await raw.request("POST", "/peer/v1/deliver", foreign)).status).toBe(403)
      } finally {
        raw.close()
      }
      expect(h.b.received).toHaveLength(0)
    }))

  test("the dialer checks all four frame fields and its own nonce, and a bad answer after item bytes is unknown", () =>
    withHomes(async (h) => {
      await open(h.a)
      const elsewhere = "host_" + "b".repeat(51) + "a"
      const echoed =
        (claim: string): Tamper["deliver"] =>
        (frame) =>
          frame.body.type === "replies"
            ? {
                ...frame,
                body: {
                  type: "replies",
                  replies: [{ ...frame.body.replies[0], attempt: { ...frame.body.replies[0].attempt, claim } }],
                },
              }
            : frame
      const cases: Array<[string, Tamper, string]> = [
        ["a correct peer", {}, "ok"],
        ["hello with another requestID", { hello: (frame) => ({ ...frame, requestID: id() }) }, "notSent"],
        [
          "hello echoing another nonce",
          { hello: (frame) => ({ ...frame, body: InterlinkNetworkProtocol.hello(id(), id()) }) },
          "notSent",
        ],
        ["hello from another service", { hello: (frame) => ({ ...frame, from: h.f.a.serviceID }) }, "notSent"],
        ["hello in another context", { hello: (frame) => ({ ...frame, context: `host:${elsewhere}` }) }, "notSent"],
        ["an answer with another requestID", { deliver: (frame) => ({ ...frame, requestID: id() }) }, "unknown"],
        ["an answer from another service", { deliver: (frame) => ({ ...frame, from: h.f.a.serviceID }) }, "unknown"],
        ["an answer echoing another claim", { deliver: echoed("8") }, "unknown"],
      ]
      for (const [index, [name, tamper, expected]] of cases.entries()) {
        const peer = await stub(h.f.b, h.f.a, tamper)
        try {
          point(h, h.f.b, peer.port, String(50 + index))
          const result = await push(h)
          if (expected === "ok") expect(result).toEqual(observation(h.f.b.serviceID))
          else expect({ name, type: String(result.type) }).toEqual({ name, type: expected })
          // A hello that does not verify means no item byte was ever written.
          expect({ name, delivered: peer.delivered() }).toEqual({ name, delivered: expected === "notSent" ? 0 : 1 })
        } finally {
          await peer.close()
        }
      }
    }))

  test("a pair that changes after hello is notSent/admission-changed, never rebased, and no item byte is sent", () => {
    let change: () => Promise<void> = async () => {}
    return withHomes(
      async (h) => {
        change = async () => {
          await reselect(h, h.f.b)
        }
        await open(h.a)
        await open(h.b)
        const result = await push(h)
        // A cached pre-hello read would still match P1 and attempt the send; B would then refuse before Continue (cause: transport).
        expect(result).toMatchObject({ type: "notSent", cause: "admission-changed" })
        expect(h.b.received).toHaveLength(0)
      },
      { a: { controls: { afterHello: () => Effect.promise(() => change()) } } },
    )
  })

  test("a correct CA and convincing hello cannot substitute another home's TLS key", () =>
    withHomes(async (h) => {
      await open(h.a)
      const correct = await stub(h.f.b, h.f.a)
      let wrongHello = 0
      const wrong = await stub(h.f.a, h.f.b, {
        hello: (frame) => {
          wrongHello++
          return frame
        },
      })
      try {
        point(h, h.f.b, wrong.port, "50")
        expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
        expect(wrongHello).toBe(0)
        expect(wrong.delivered()).toBe(0)
        point(h, h.f.b, correct.port, "51")
        expect(await push(h)).toEqual(observation(h.f.b.serviceID))
        expect(correct.delivered()).toBe(1)
        expect(h.a.events).toContainEqual({ type: "address-changed", serviceID: h.f.b.serviceID, context: h.f.context })
        expect(h.a.events.filter((event) => event.type === "reachable")).toHaveLength(1)
      } finally {
        await correct.close()
        await wrong.close()
      }
    }))

  test("a compatible baseline peer can receive a message but not a feature it did not negotiate", () =>
    withHomes(async (h) => {
      await open(h.a)
      const peer = await stub(h.f.b, h.f.a, {
        hello: (frame) => ({
          ...frame,
          body: { ...frame.body, capabilities: ["native-items-v1", "query-v1"] },
        }),
      })
      try {
        point(h, h.f.b, peer.port)
        const message = frozenMessage(h, h.f.a, h.f.b).item
        if (message.kind !== "message") throw new Error("Fixture item is not a message")
        const reset = InterlinkNetworkCodec.freezeItem({ ...message, pairReset: message.sentAt })
        expect(await run(h.a.transport.deliver(h.f.context, h.f.b.serviceID, reset, pair(h), "7"))).toMatchObject({
          type: "notSent",
          cause: "transport",
        })
        expect(peer.delivered()).toBe(0)
        expect(await push(h)).toEqual(observation(h.f.b.serviceID))
        expect(peer.delivered()).toBe(1)
      } finally {
        await peer.close()
      }
    }))

  test("sixteen authenticated requests can wait for DATA; the seventeenth is refused before Continue", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
      const waiting: ReturnType<typeof raw.begin>[] = []
      try {
        for (let index = 0; index < 16; index++) {
          const stream = raw.begin("POST", "/peer/v1/deliver", { expect: "100-continue" })
          waiting.push(stream)
          await new Promise<void>((resolve, reject) => {
            stream.once("continue", resolve)
            stream.once("error", reject)
          })
        }
        const ninth = () =>
          raw.request("POST", "/peer/v1/deliver", deliverFrame(h, { from: h.f.a, to: h.f.b }), {
            expect: "100-continue",
          })
        expect(await ninth()).toMatchObject({ status: 503, continued: false })
        expect(await pushBack(h)).toEqual(observation(h.a.material.serviceID))
        expect(h.b.received).toHaveLength(0)
        waiting.shift()?.close()
        await until(async () => (await ninth()).status === 200)
        expect(h.b.received).toHaveLength(1)
      } finally {
        for (const stream of waiting) stream.close()
        raw.close()
      }
    }))

  test("a body wait is bounded and releases its permit without launching K", () =>
    withHomes(
      async (h) => {
        await open(h.b)
        const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
        try {
          const noBody = raw.begin("POST", "/peer/v1/deliver", { expect: "100-continue" })
          const result = await new Promise<number>((resolve, reject) => {
            noBody.on("error", reject)
            noBody.once("response", (headers) => resolve(headers[":status"] ?? 0))
          })
          expect(result).toBe(504)
          expect(h.b.received).toHaveLength(0)
          const valid = await raw.request("POST", "/peer/v1/deliver", deliverFrame(h, { from: h.f.a, to: h.f.b }), {
            expect: "100-continue",
          })
          expect(valid).toMatchObject({ status: 200, continued: true })
        } finally {
          raw.close()
        }
      },
      { b: { settings: { inboundRequests: 1, attemptMs: 500 } } },
    ))

  test("K keeps running after its HTTP exchange is gone and holds its request permit until it exits", () => {
    const gate = Deferred.makeUnsafe<void>()
    let entered = () => {}
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let interrupted = false
    return withHomes(
      async (h) => {
        h.b.behaviour.receive = () =>
          Effect.gen(function* () {
            entered()
            yield* Deferred.await(gate)
            return observation(h.b.material.serviceID)
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true
              }),
            ),
          )
        await open(h.a)
        await open(h.b)
        // The dialer's own attempt deadline ends the exchange while K is still working.
        expect(await push(h)).toMatchObject({ type: "unknown" })
        await reached
        expect(h.b.received).toHaveLength(1)
        expect(interrupted).toBe(false)
        // The only permit is still K's, so the next attempt cannot even say hello.
        expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
        Deferred.doneUnsafe(gate, Effect.void)
        await until(async () => (await push(h)).type === "deferred")
        expect(interrupted).toBe(false)
      },
      { a: { settings: { attemptMs: 500 } }, b: { settings: { inboundRequests: 1 } } },
    )
  })

  test("full inbound handshakes refuse the ninth without blocking an outbound dial; close and deadline release slots", () =>
    withHomes(
      async (h) => {
        await open(h.a)
        await open(h.b)
        const port = await portOfB(h)
        const pending = []
        for (let i = 0; i < 8; i++) pending.push(await stall(port))
        const first = pending[0]
        const second = pending[1]
        const extra = await stall(port)
        expect(await closed(extra, 700)).toBe(true)
        expect(pending.some((socket) => socket.destroyed)).toBe(false)
        expect(await pushBack(h)).toEqual(observation(h.a.material.serviceID))
        expect(pending.every((socket) => !socket.destroyed)).toBe(true)
        first.destroy()
        const kept: Awaited<ReturnType<typeof stall>>[] = []
        // The freed slot is usable again once the listener has seen the close.
        await until(async () => {
          const next = await stall(port)
          if (await closed(next, 150)) return false
          kept.push(next)
          return true
        })
        expect(await closed(second)).toBe(true)
        await until(async () => (await push(h)).type === "deferred")
        for (const socket of kept) socket.destroy()
      },
      { b: { settings: { handshakeMs: 1_500 } } },
    ))

  test("an established connection outlives the handshake deadline", () =>
    withHomes(
      async (h) => {
        await open(h.a)
        await open(h.b)
        const raw = await client(await portOfB(h), authority(h.f.a), credentialsOf(h.f.a))
        try {
          // A negative control that needs time to pass: several deadlines go by, then the same connection is used.
          await new Promise((resolve) => setTimeout(resolve, 600))
          expect((await raw.request("POST", "/peer/v1/hello", helloFrame(h, h.f.a, h.f.b))).status).toBe(200)
        } finally {
          raw.close()
        }
      },
      { b: { settings: { handshakeMs: 150 } } },
    ))

  test("the outbound request cap rejects a second attempt before it can reach the receiver", () =>
    withHomes(
      async (h) => {
        await open(h.a)
        await open(h.b)
        const unblock = Deferred.makeUnsafe<void>()
        h.b.behaviour.receive = () =>
          h.b.received.length === 1
            ? Deferred.await(unblock).pipe(Effect.as(observation(h.b.material.serviceID)))
            : Effect.succeed(observation(h.b.material.serviceID))
        const active = push(h)
        try {
          await until(() => h.b.received.length === 1)
          expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
          expect(h.b.received).toHaveLength(1)
        } finally {
          await run(Deferred.succeed(unblock, undefined))
          expect(await active).toEqual(observation(h.b.material.serviceID))
        }
      },
      { a: { settings: { outboundRequests: 1 } } },
    ))

  test("the outbound handshake cap bounds actual connections, not just reported results", () =>
    withHomes(
      async (h) => {
        await open(h.a)
        const sockets: Socket[] = []
        const silent = createServer((socket) => {
          socket.on("error", () => socket.destroy())
          sockets.push(socket)
        })
        const listening = once(silent, "listening")
        silent.listen(0, "127.0.0.1")
        await listening
        try {
          const address = silent.address()
          if (address === null || typeof address === "string") throw new Error("Missing fixture listener")
          point(h, h.f.b, address.port)
          const connected = once(silent, "connection")
          const pending = push(h)
          await connected
          expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
          expect(sockets).toHaveLength(1)
          for (const socket of sockets) socket.destroy()
          expect(await pending).toMatchObject({ type: "notSent" })
        } finally {
          for (const socket of sockets) socket.destroy()
          await new Promise<void>((resolve) => {
            silent.close(() => resolve())
          })
        }
      },
      { a: { settings: { outboundHandshakes: 1, handshakeMs: 700 } } },
    ))

  test("opening publishes once with no guard held, defers while publishing and answers from the current state", () =>
    withHomes(async (h) => {
      await open(h.b)
      let published = 0
      const seen: { state?: string; guard?: string; during?: unknown } = {}
      const result = await run(
        h.a.transport.openDispatch(() =>
          Effect.gen(function* () {
            published++
            seen.state = h.a.transport.dispatchState().type
            const taken = h.f.vault.read()
            seen.guard = "type" in taken ? "busy" : "free"
            if (!("type" in taken)) taken.release()
            // A peer that reaches this listener while it is publishing is deferred before K.
            seen.during = yield* h.b.transport.deliver(
              h.f.context,
              h.a.material.serviceID,
              frozenMessage(h, h.b.material, h.a.material),
              reverse(pair(h)),
              "1",
            )
          }),
        ),
      )
      expect(result).toEqual({ type: "open" })
      expect(published).toBe(1)
      expect(seen.state).toBe("opening")
      expect(seen.guard).toBe("free")
      expect(seen.during).toMatchObject({ type: "notSent", cause: "transport" })
      expect(h.a.received).toHaveLength(0)
      expect(await run(h.a.transport.openDispatch(() => Effect.void))).toEqual({ type: "open" })
      expect(published).toBe(1)
      expect(await pushBack(h)).toEqual(observation(h.a.material.serviceID))
    }))

  test("the signed address names the actual listener, and a restart republishes a fresh one", () =>
    withHomes(async (h) => {
      await open(h.a)
      const first = await contact(h.b, h.f.a, h.f.context)
      expect(first.endpoints).toHaveLength(1)
      expect(first.endpoints[0]).toMatch(/^https:\/\/127\.0\.0\.1:[1-9][0-9]*\/peer\/v1$/)
      expect(first.addressVersion).toBe("1")
      const port = portOf(first.endpoints[0])
      const raw = await client(port, authority(h.f.a), credentialsOf(h.f.b))
      try {
        expect((await raw.request("GET", "/")).status).toBe(404)
      } finally {
        raw.close()
      }
      await stop(h.a)
      expect(await accepts(port)).toBe(false)
      h.a = revive(h.a)
      expect(await open(h.a)).toEqual({ type: "open" })
      const second = await contact(h.b, h.f.a, h.f.context)
      expect(second.addressVersion).toBe("2")
      expect(second.bootID).not.toBe(first.bootID)
      const again = await client(portOf(second.endpoints[0]), authority(h.f.a), credentialsOf(h.f.b))
      try {
        expect((await again.request("GET", "/")).status).toBe(404)
      } finally {
        again.close()
      }
    }))

  test("an unissued own signature blocks opening without writing; an issued predecessor can be superseded", () =>
    withHomes(async (h) => {
      point(h, h.f.a, 42001, "1")
      expect(await open(h.a)).toEqual({ type: "open" })
      expect((await contact(h.b, h.f.a, h.f.context)).addressVersion).toBe("2")
      point(h, h.f.b, 42002, "1", false)
      expect((await contact(h.a, h.f.b, h.f.context)).addressVersion).toBe("1")
      const planted = snapshot(h)
      let called = false
      const result = await run(
        h.b.transport.openDispatch(() =>
          Effect.sync(() => {
            called = true
          }),
        ),
      )
      expect(result).toMatchObject({ type: "off", failure: { cause: "identity" } })
      expect(called).toBe(false)
      expect(h.b.provider.fact.type).toBe("active")
      expect(h.b.events).toEqual([])
      expect(snapshot(h)).toEqual(planted)
    }))

  test("a fatal listener loss writes off before the sink and never resurrects", () => {
    let captured: Http2SecureServer | undefined
    return withHomes(
      async (h) => {
        const seen: Array<{ type: string; state: string }> = []
        h.b.transport.subscribe((event) => seen.push({ type: event.type, state: h.b.transport.dispatchState().type }))
        expect(await open(h.b)).toEqual({ type: "open" })
        captured?.emit("error", Object.assign(new Error("Fixture accept pressure"), { code: "EMFILE" }))
        expect(seen).toEqual([])
        await open(h.a)
        expect(await push(h)).toEqual(observation(h.b.material.serviceID))
        seen.splice(0)
        captured?.close()
        await until(() => seen.length > 0)
        expect(seen).toEqual([{ type: "dispatch-off", state: "off" }])
        expect(h.b.transport.dispatchState()).toMatchObject({ type: "off", failure: { cause: "listener" } })
        expect(await open(h.b)).toMatchObject({ type: "off", failure: { cause: "listener" } })
        expect(h.b.events.filter((event) => event.type === "dispatch-off")).toHaveLength(1)
        // The application's local reads and its subscription are not the listener's: they survive.
        const taken = await run(h.b.transport.validity(h.f.a.serviceID, h.f.context))
        expect("type" in taken).toBe(false)
        if (!("type" in taken)) taken.release()
      },
      {
        b: {
          controls: {
            afterOpen: (server) => {
              captured = server
            },
          },
        },
      },
    )
  })

  test("a listener lost right after the open state is written is still reported exactly once", () =>
    withHomes(
      async (h) => {
        await open(h.b)
        await until(() => h.b.transport.dispatchState().type === "off")
        await until(() => h.b.events.length > 0)
        expect(h.b.events).toHaveLength(1)
        expect(h.b.events[0].type).toBe("dispatch-off")
      },
      {
        b: {
          controls: {
            afterOpen: (server) => {
              server.close()
            },
          },
        },
      },
    ))

  test("setup failures leave links off with a typed cause and emit no dispatch-off", () =>
    withHomes(
      async (h) => {
        expect(await open(h.a)).toMatchObject({ type: "off", failure: { cause: "listener" } })
        expect(h.a.events).toEqual([])
        expect(h.a.received).toHaveLength(0)
        // A collision that outlasts the bounded wait is store-busy, and nothing retries in the background afterwards.
        const held = h.f.vault.read()
        if ("type" in held) throw new Error("Fixture read is busy")
        try {
          expect(await open(h.b)).toMatchObject({ type: "off", failure: { cause: "store-busy" } })
        } finally {
          held.release()
        }
        expect(h.b.transport.dispatchState()).toMatchObject({ type: "off", failure: { cause: "store-busy" } })
        expect(h.b.events).toEqual([])
      },
      {
        a: { controls: { beforeBind: () => Effect.fail(new Error("fixture")) } },
        b: { settings: { registrySetupWaitMs: 40 } },
      },
    ))

  test("a K publish fault and a post-publish fault each clean the listener without a fatal event", () =>
    withHomes(
      async (h) => {
        expect(
          await run(h.a.transport.openDispatch(() => Effect.die(new Error("Fixture K publication")))),
        ).toMatchObject({ type: "off", failure: { cause: "publication" } })
        let published = false
        expect(
          await run(
            h.b.transport.openDispatch(() =>
              Effect.sync(() => {
                published = true
              }),
            ),
          ),
        ).toMatchObject({ type: "off", failure: { cause: "publication" } })
        expect(published).toBe(true)
        for (const [peer, own] of [
          [h.b, h.a],
          [h.a, h.b],
        ] as const) {
          expect(await accepts(portOf((await contact(peer, own.material, h.f.context)).endpoints[0]))).toBe(false)
          expect(own.events).toEqual([])
        }
      },
      { b: { controls: { beforeOpen: () => Effect.fail(new Error("Fixture after publish")) } } },
    ))

  test("publication observed but durability unconfirmed leaves links off and does not retract the address", () => {
    let armed = false
    return withHomes(
      async (h) => {
        await open(h.a)
        armed = true
        expect(await open(h.b)).toMatchObject({
          type: "off",
          failure: { cause: "publication", observation: expect.stringContaining("generation: 3") },
        })
        expect(h.b.events).toEqual([])
        expect(snapshot(h).generation).toBe("3")
        expect(await accepts(await portOfB(h))).toBe(false)
      },
      {
        store: {
          cut: (name) => {
            if (armed && name === "after-replace") throw new Error("Fixture flush failure")
          },
        },
      },
    )
  })

  test.each([
    { name: "999ms guarded", replace: 999, seal: 0, join: 0, warning: null },
    {
      name: "1000ms guarded",
      replace: 1_000,
      seal: 0,
      join: 0,
      warning: { phase: "registry-replace", durationMs: 1_000 },
    },
    {
      name: "two slow phases warn once",
      replace: 1_010,
      seal: 1_250,
      join: 0,
      warning: { phase: "seal-stage", durationMs: 1_250 },
    },
    { name: "awaited worker time does not warn", replace: 0, seal: 0, join: 1_250, warning: null },
  ])("address publication warning: $name", ({ replace, seal, join, warning }) => {
    let at = 0
    let warnedWithGuardFree = false
    return withHomes(
      async (h) => {
        const messages: unknown[] = []
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel !== "Warn") return
          messages.push(message)
          const read = h.f.vault.read()
          if (!("type" in read)) {
            read.release()
            warnedWithGuardFree = true
          }
          throw new Error("Fixture logger defect after capture")
        })
        const opened = await run(
          h.b.transport.openDispatch(() => Effect.void).pipe(Effect.provide(Logger.layer([logger]))),
        )
        expect(opened).toEqual({ type: "open" })
        expect(snapshot(h).generation).toBe("2")
        expect(messages).toEqual(warning ? [["slow Interlink address publication", warning]] : [])
        expect(warnedWithGuardFree).toBe(warning !== null)
      },
      {
        store: {
          cut: (cut) => {
            if (cut === "before-replace") at += replace
          },
          address: {
            spanClock: () => at,
            staged: () => {
              at += seal
            },
            joined: () => {
              at += join
            },
          },
        },
      },
    )
  })

  for (const fault of ["crash", "js-stuck", "native-sleep"] as const) {
    test(`address worker ${fault}: off does not release a busy home lease, and recovery after join is possible`, () => {
      let mode: WorkControls["mode"] = fault
      let entered = 0
      let joined = 0
      return withHomes(
        async (h) => {
          let kPublications = 0
          const start = performance.now()
          const opened = await run(
            h.b.transport.openDispatch(() =>
              Effect.sync(() => {
                kPublications++
              }),
            ),
          )
          const elapsed = performance.now() - start
          const stages = () =>
            readdirSync(join(h.f.root, "vault")).filter((name) => name.startsWith("registry.json.tmp."))
          expect(opened).toMatchObject({ type: "off", failure: { cause: "address" } })
          expect(h.b.transport.dispatchState().type).toBe("off")
          expect(h.b.provider.fact.type).toBe("active")
          expect(kPublications).toBe(0)
          expect(h.b.events).toEqual([])
          expect(snapshot(h).generation).toBe("1")
          expect(entered).toBe(fault === "crash" ? 0 : 1)

          if (fault === "native-sleep") {
            // Compare these observations against a native call that is still running, not just a delayed reply.
            expect(elapsed).toBeLessThan(2_000)
            expect(joined).toBe(0)
            expect(stages()).toHaveLength(1)
            expect(h.f.vault.lease(h.f.pathsB.home, holder("helper"))).toMatchObject({ type: "busy" })
            expect(() => h.f.leaseB.release()).toThrow("publication still owns")
            expect(await h.b.provider.publishAddress("https://127.0.0.1:42001/peer/v1", id())).toMatchObject({
              type: "busy",
            })
            let closed = false
            const closing = stop(h.b).then(() => {
              closed = true
            })
            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(closed).toBe(false)
            expect(joined).toBe(0)
            expect(entered).toBe(1)
            await closing
            expect(closed).toBe(true)
          } else {
            await stop(h.b)
          }
          expect(joined).toBe(1)
          expect(stages()).toEqual([])
          h.f.leaseB.release()
          const lease = h.f.vault.lease(h.f.pathsB.home, holder("service"))
          if ("type" in lease) throw new Error("The fixture home could not be leased after join")
          h.f.leaseB = lease
          const provider = h.f.vault.attach(h.f.referenceB, h.f.pathsB, lease, h.f.clock)
          if ("type" in provider) throw new Error("The fixture home could not be attached after join")
          mode = undefined
          h.b = revive({ ...h.b, provider })
          expect(await open(h.b)).toMatchObject({ type: "open" })
          expect(snapshot(h).generation).toBe("2")
          expect(joined).toBe(2)
        },
        {
          store: {
            address: {
              get mode() {
                return mode
              },
              get budgetMs() {
                return mode === undefined ? 10_000 : 900
              },
              waiting: () => {
                entered++
              },
              joined: () => {
                joined++
              },
            },
          },
        },
      )
    }, 12_000)
  }

  test("interrupting one opening flight completes its waiters without leaking its listener", () => {
    const reached = Deferred.makeUnsafe<void>()
    return withHomes(
      async (h) => {
        const primary = Effect.runFork(h.b.transport.openDispatch(() => Effect.void))
        await run(Deferred.await(reached))
        const joined = Effect.runFork(h.b.transport.openDispatch(() => Effect.die("unexpected second publication")))
        await run(Fiber.interrupt(primary))
        expect(await run(Fiber.join(joined))).toMatchObject({ type: "off", failure: { cause: "shutdown" } })
        expect(await accepts(await portOfB(h))).toBe(false)
        expect(await open(h.b)).toMatchObject({ type: "off" })
        expect(h.b.events).toEqual([])
      },
      {
        b: { controls: { beforeOpen: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)) } },
      },
    )
  })

  test("shutdown closes everything the transport owns and is not a fatal loss", () =>
    withHomes(async (h) => {
      await open(h.a)
      await open(h.b)
      const port = await portOfB(h)
      expect(await accepts(port)).toBe(true)
      await stop(h.b)
      expect(await accepts(port)).toBe(false)
      expect(h.b.transport.dispatchState()).toMatchObject({ type: "off", failure: { cause: "shutdown" } })
      expect(h.b.events).toEqual([])
      expect(await open(h.b)).toMatchObject({ type: "off" })
      expect(await push(h)).toMatchObject({ type: "notSent" })
    }))

  test("the application clock can deny an incoming certificate and stop outbound DATA after hello", () => {
    const expired = 2 * 365 * 86_400_000
    let inboundSkew = expired
    let outboundSkew = 0
    let expiresAfterHello = false
    const base = Context.get(Context.empty(), Clock.Clock)
    const shifted = (skew: () => number) =>
      Context.add(Context.empty(), Clock.Clock, {
        currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + skew(),
        currentTimeMillis: Effect.sync(() => base.currentTimeMillisUnsafe() + skew()),
        currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(skew()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => base.currentTimeNanosUnsafe() + BigInt(skew()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration),
      })
    return withHomes(
      async (h) => {
        await open(h.a)
        await open(h.b)
        // The operating system accepts the certificates; N, on its own clock, finds them expired.
        expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
        expect(h.b.received).toHaveLength(0)
        inboundSkew = 0
        expiresAfterHello = true
        expect(await push(h)).toMatchObject({ type: "notSent", cause: "transport" })
        expect(h.b.received).toHaveLength(0)
        outboundSkew = 0
        expiresAfterHello = false
        expect(await push(h)).toEqual(observation(h.b.material.serviceID))
      },
      {
        a: {
          services: shifted(() => outboundSkew),
          controls: {
            afterHello: () =>
              Effect.sync(() => {
                if (expiresAfterHello) outboundSkew = expired
              }),
          },
        },
        b: { services: shifted(() => inboundSkew) },
      },
    )
  })
})

describe("setup acquisition", () => {
  const busy: Busy = { type: "busy", observation: "fixture" }

  it.effect("retries only busy within one deadline and returns the first real result", () =>
    Effect.gen(function* () {
      let tries = 0
      const fiber = yield* Effect.forkChild(
        InterlinkNetworkSetup.acquire(() => (++tries < 3 ? busy : "done"), { budgetMs: 2_000, random: () => 0.5 }),
        { startImmediately: true },
      )
      yield* advance(() => tries >= 3)
      expect(yield* Fiber.join(fiber)).toBe("done")
      expect(tries).toBe(3)
    }),
  )

  it.effect("returns the last busy at its deadline and never waits past it", () =>
    Effect.gen(function* () {
      let tries = 0
      const fiber = yield* Effect.forkChild(
        InterlinkNetworkSetup.acquire(
          () => {
            tries++
            return busy
          },
          { budgetMs: 100, random: () => 0.999 },
        ),
        { startImmediately: true },
      )
      yield* advance(() => fiber.pollUnsafe() !== undefined)
      expect(yield* Fiber.join(fiber)).toEqual(busy)
      expect(tries).toBeGreaterThan(1)
    }),
  )

  it.effect("stops at once when the caller is shutting down", () =>
    Effect.gen(function* () {
      let tries = 0
      const result = yield* InterlinkNetworkSetup.acquire(
        () => {
          tries++
          return busy
        },
        { budgetMs: 2_000, stopped: () => true },
      )
      expect(result.type).toBe("busy")
      expect(tries).toBe(0)
    }),
  )

  it.effect("a first success never waits and a thrown fault is not retried", () =>
    Effect.gen(function* () {
      expect(yield* InterlinkNetworkSetup.acquire(() => "first", { budgetMs: 2_000 })).toBe("first")
      let tries = 0
      const failed = yield* Effect.exit(
        InterlinkNetworkSetup.acquire(
          () => {
            tries++
            throw new Error("fixture fault")
          },
          { budgetMs: 2_000 },
        ),
      )
      expect(failed._tag).toBe("Failure")
      expect(tries).toBe(1)
    }),
  )
})
