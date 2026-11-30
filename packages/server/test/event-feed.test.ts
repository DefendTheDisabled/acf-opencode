import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/schema/credential"
import { Event } from "@opencode/schema/event"
import { IntegrationID } from "@opencode/schema/integration-id"
import { Deferred, Effect, Exit, Fiber, Option, Schema, Scope, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { EventFeed } from "../src/event-feed"

const Internal = Bus.ephemeral({ type: "test.internal", schema: { value: Schema.String } })

const event = (id: string): Event.Payload<typeof Agent.Event.Updated> => ({
  id: Event.ID.make(`evt_${id}`),
  created: Date.now(),
  type: Agent.Event.Updated.type,
  data: {},
})

const internal = (value: string): Event.Payload<typeof Internal> => ({
  id: Event.ID.create(),
  created: Date.now(),
  type: Internal.type,
  data: { value },
})

function makeSource() {
  let subscriber: Bus.Subscriber | undefined
  return {
    observe: (next: Bus.Subscriber) =>
      Effect.sync(() => {
        subscriber = next
        return Effect.sync(() => {
          if (subscriber === next) subscriber = undefined
        })
      }),
    publish: (event: Event.Payload) => Effect.suspend(() => (subscriber ? subscriber(event) : Effect.void)),
  }
}

describe("EventFeed", () => {
  test("preserves the public SSE frame encoding", () => {
    const payload = event("wire")
    expect(EventFeed.frame(payload)).toBe(`data: ${JSON.stringify(payload)}\n\n`)
  })

  it.effect("encodes once and delivers the same frame to every subscriber", () =>
    Effect.gen(function* () {
      let encodes = 0
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          encodes += 1
          return event.type
        },
      })
      const first = (yield* feed.subscribe()).events
      const second = (yield* feed.subscribe()).events
      const left = yield* first.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* second.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("example"))

      expect([Array.from(yield* Fiber.join(left)), Array.from(yield* Fiber.join(right))]).toEqual([
        [Agent.Event.Updated.type],
        [Agent.Event.Updated.type],
      ])
      expect(encodes).toBe(1)
    }),
  )

  it.effect("delivers only the requested event types to filtered subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const filtered = (yield* feed.subscribe([Credential.Event.Switched.type])).events
      const all = (yield* feed.subscribe()).events
      const left = yield* filtered.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* all.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("ignored"))
      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(left))).toEqual([Credential.Event.Switched.type])
      expect(Array.from(yield* Fiber.join(right))).toEqual([Agent.Event.Updated.type, Credential.Event.Switched.type])
    }),
  )

  it.effect("fails only the subscriber that exceeds its lag capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        capacity: 1,
        encode: (event) => event.id,
      })
      const slow = (yield* feed.subscribe()).events
      const fast = (yield* feed.subscribe()).events
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const received = new Array<string>()
      const fastFiber = yield* fast.pipe(
        Stream.take(3),
        Stream.runForEach((frame) =>
          Effect.sync(() => received.push(frame)).pipe(
            Effect.andThen(
              frame === "evt_one"
                ? Deferred.succeed(first, undefined)
                : frame === "evt_two"
                  ? Deferred.succeed(second, undefined)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      )

      yield* source.publish(event("one"))
      yield* Deferred.await(first)
      yield* source.publish(event("two"))
      yield* Deferred.await(second)
      yield* source.publish(event("three"))

      yield* Fiber.join(fastFiber)

      const result = yield* slow.pipe(Stream.runCollect, Effect.exit)
      expect(received).toEqual(["evt_one", "evt_two", "evt_three"])
      expect(Exit.isFailure(result)).toBeTrue()
      if (Exit.isSuccess(result)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(EventFeed.SubscriberOverflowError)
    }),
  )

  it.effect("delivers global credential events to public subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events
      const received = yield* stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(received))).toEqual([Credential.Event.Switched.type])
    }),
  )

  it.effect("filters internal events before they consume subscriber capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 1, encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events

      yield* source.publish(internal("one"))
      yield* source.publish(internal("two"))
      yield* source.publish(event("public"))

      expect(Array.from(yield* stream.pipe(Stream.take(1), Stream.runCollect))).toEqual([Agent.Event.Updated.type])
    }),
  )

  it.effect("disconnects current subscribers after an encoding failure and continues for later subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          if (event.id === Event.ID.make("evt_bad")) throw new Error("invalid event")
          return event.id
        },
      })
      const current = (yield* feed.subscribe()).events
      const failed = yield* current.pipe(Stream.runCollect, Effect.exit, Effect.forkScoped)

      yield* source.publish(event("bad"))
      const exit = yield* Fiber.join(failed)

      const next = (yield* feed.subscribe()).events
      const received = yield* next.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* source.publish(event("good"))

      expect(Exit.isFailure(exit)).toBeTrue()
      if (Exit.isSuccess(exit)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toBeInstanceOf(EventFeed.EncodingError)
      expect(Array.from(yield* Fiber.join(received))).toEqual(["evt_good"])
    }),
  )

  // ACF: CP-int-017. The live IDs server info reports; the HTTP test proves both handlers share this feed.
  it.effect("lists each subscription by random ID until its scope ends, through overflow and encoding failure", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        capacity: 1,
        encode: (event) => {
          if (event.id === Event.ID.make("evt_bad")) throw new Error("invalid event")
          return event.id
        },
      })
      expect(yield* feed.live).toEqual([])
      const released = yield* Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* feed.subscribe()
          expect(subscription.subscription).toMatch(/^evs_[0-9a-f]{32}$/)
          expect(yield* feed.live).toEqual([subscription.subscription])
          return subscription.subscription
        }),
      )
      expect(yield* feed.live).toEqual([])

      // B's subscription lives in its own scope, as the event route's lives in its response stream's.
      const typed = yield* feed.subscribe([Credential.Event.Switched.type]) // A: typed, so agent events pass it by
      const scopeB = yield* Scope.make()
      const overflowing = yield* feed.subscribe().pipe(Scope.provide(scopeB)) // B: not read yet, so it overflows
      expect(new Set([released, overflowing.subscription, typed.subscription]).size).toBe(3)
      expect(yield* feed.live).toEqual([typed.subscription, overflowing.subscription])
      yield* source.publish(event("one"))
      yield* source.publish(event("two"))
      // B gets nothing more, but it still holds a buffered frame: it must stay counted, or A could look alone.
      expect(yield* feed.live).toEqual([typed.subscription, overflowing.subscription])
      const drained = yield* overflowing.events.pipe(Stream.runCollect, Effect.exit)
      expect(Exit.isFailure(drained)).toBe(true)
      expect(yield* feed.live).toEqual([typed.subscription, overflowing.subscription])
      yield* Scope.close(scopeB, Exit.void)
      expect(yield* feed.live).toEqual([typed.subscription])

      // An encoding failure ends delivery to every stream, and each stays listed until its own scope ends.
      const scopeC = yield* Scope.make()
      const c = yield* feed.subscribe().pipe(Scope.provide(scopeC))
      yield* source.publish({
        id: Event.ID.make("evt_bad"),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: { credentialID: Credential.ID.make("cred_test"), integrationID: IntegrationID.make("openai") },
      })
      expect(yield* feed.live).toEqual([typed.subscription, c.subscription])
      yield* Scope.close(scopeC, Exit.void)
      expect(yield* feed.live).toEqual([typed.subscription])
    }),
  )

  it.effect("the route's glue: a stream whose subscription opens inside it leaves the list once it has ended", () =>
    Effect.gen(function* () {
      // ACF: CP-int-017. The event route builds its body as `Stream.unwrap(feed.subscribe(...))`, so the subscription's scope
      // closes when the body stream ends, after its buffered frames have gone out.
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 1, encode: (event) => event.id })
      let id: string | undefined
      const body = Stream.unwrap(
        feed.subscribe().pipe(
          Effect.map((subscription) => {
            id = subscription.subscription
            return subscription.events
          }),
        ),
      )
      const started = yield* Deferred.make<void>()
      const frames: string[] = []
      const run = yield* body.pipe(
        Stream.runForEach((frame) =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.sync(() => frames.push(frame)))),
        ),
        Effect.exit,
        Effect.forkScoped,
      )
      while (id === undefined) yield* Effect.yieldNow
      yield* source.publish(event("one"))
      yield* Deferred.await(started)
      expect(yield* feed.live).toEqual([id!])
      // Overflow it: two events land before the body can read one more.
      yield* source.publish(event("two"))
      yield* source.publish(event("three"))
      const exit = yield* Fiber.join(run)
      expect(Exit.isFailure(exit)).toBe(true)
      // The buffered frame went out before the stream failed; only then did the subscription leave the list.
      expect(frames).toEqual(["evt_one", "evt_two"])
      expect(yield* feed.live).toEqual([])
    }),
  )

  test("offers nothing that takes a subscription ID: subscribe takes only event types", () => {
    // ACF: CP-int-017. A source check of the feed's whole surface: a lookup, close or resume by ID would add a key here.
    const surface = Effect.runSync(
      Effect.scoped(EventFeed.make(makeSource().observe).pipe(Effect.map((feed) => Object.keys(feed).sort()))),
    )
    // v2.4.3: `open` folded into upstream's `subscribe`, which now returns the subscription ID too.
    expect(surface).toEqual(["live", "subscribe"])
  })
})

it.live("each stream gets its own ID, and a failing extension never fails it", () =>
  Effect.gen(function* () {
    const source = makeSource()
    const opened: Array<{ stream: string; send: Parameters<EventFeed.Extension["open"]>[1] }> = []
    const feed = yield* EventFeed.make(source.observe, {
      extensions: [
        { open: () => Effect.die(new Error("broken")) },
        { open: (stream, send) => Effect.sync(() => void opened.push({ stream, send })) },
      ],
    })
    const first = yield* feed.subscribe()
    const second = yield* feed.subscribe()
    // ACF: CP-int-017. Extensions get the address (id); subscription is the listed subscription ID, a different value.
    expect(opened.map((item) => item.stream)).toEqual([first.id, second.id])
    expect(first.id).not.toBe(second.id)
    expect(first.subscription).not.toBe(second.subscription)
    expect(first.subscription).toMatch(/^evs_[0-9a-f]{32}$/)
    expect(first.id).not.toBe(first.subscription)
    // The address is accepted by experimental.space.subscribe, so it is never listed.
    expect(yield* feed.live).toEqual([first.subscription, second.subscription])
    // A cyclic payload cannot be encoded; it is dropped instead of failing the stream.
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const send = opened[0]?.send
    if (send) yield* send({ ...event("bad"), data: cyclic })
    yield* source.publish(event("ok"))
    const [frame] = yield* first.events.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map((frames) => Array.from(frames)),
    )
    expect(frame && JSON.parse(frame.slice("data: ".length)).id).toBe("evt_ok")
  }),
)
