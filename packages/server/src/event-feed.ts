export * as EventFeed from "./event-feed"

import { Bus } from "@opencode/core/bus"
import { Event } from "@opencode/schema/event"
import { ServerEvent } from "@opencode/schema/server-event"
import { isOpenCodeEvent, type OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Cause, Context, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect"

export const SubscriberCapacity = 4_096

export class SubscriberOverflowError extends Schema.TaggedError<SubscriberOverflowError>()(
  "EventFeed.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export class EncodingError extends Schema.TaggedError<EncodingError>()("EventFeed.EncodingError", {
  eventID: Event.ID,
  eventType: Schema.String,
  cause: Schema.Defect(),
}) {}

export type Error = SubscriberOverflowError | EncodingError

/**
 * One event stream and its two random IDs, which are different on purpose.
 *
 * `id` is upstream's (#63998): the random ID that addresses this stream, e.g. in `experimental.space.subscribe`, and the
 * one extensions get. The stream's `server.connected` frame carries it as `stream`. It is never listed, since an
 * endpoint accepts it.
 */
export interface Subscription {
  readonly id: string
  /**
   * ACF: CP-int-017 (V2-81). The subscription ID: `live` (and so server info's `experimental.eventStreamIDs`) lists it
   * for as long as the subscription is held, and the stream's `server.connected` frame carries it as
   * `experimental.subscription`. No endpoint accepts it as input. The v2.4.3 merge keeps upstream's `id` for the
   * address, so upstream code reads it unchanged; ACF's ID has this name of its own (the merge lead's and the Interlink
   * owner's decision). The wire names differ from these field names; test/event-stream-ids.test.ts pins the wire.
   */
  readonly subscription: ServerEvent.SubscriptionID
  readonly events: Stream.Stream<string, Error>
}

export interface Interface {
  /**
   * Opens a stream of encoded events, with the random ID that addresses it, e.g. to subscribe it to more events, and
   * ACF's subscription ID.
   */
  readonly subscribe: (types?: ReadonlyArray<string>) => Effect.Effect<Subscription, never, Scope.Scope>
  /**
   * ACF: CP-int-017. The IDs of the subscriptions live at this instant, in one snapshot, so its length is their count.
   * A subscription is listed from when it is opened until its scope is released: after overflow or an encoding failure
   * it gets no further events, but stays listed while its stream drains. Nothing here takes an ID.
   */
  readonly live: Effect.Effect<ReadonlyArray<ServerEvent.SubscriptionID>>
}

/**
 * Adds events from outside the bus. `open` runs once for each stream, with its ID and a `send` that reaches that
 * stream, whatever its `types`, until the stream closes along with the scope `open` gets.
 */
export interface Extension {
  readonly open: (
    // ACF: the address (`Subscription.id`), never the listed subscription ID.
    stream: string,
    send: (event: OpenCodeEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/server/EventFeed") {}

export function frame(event: OpenCodeEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

interface Subscriber {
  readonly subscription: ServerEvent.SubscriptionID
  readonly types: ReadonlySet<string> | undefined
}

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: {
    readonly capacity?: number
    readonly encode?: (event: OpenCodeEvent) => string
    readonly extensions?: ReadonlyArray<Extension>
  },
) {
  const capacity = options?.capacity ?? SubscriberCapacity
  const render = options?.encode ?? frame
  const subscribers = new Map<Queue.Queue<string, Error>, Subscriber>()
  // ACF: CP-int-017. Membership follows the subscription's scope, not delivery: overflow or an encoding failure stops
  // delivery at once, but the stream stays listed until its output has drained or been cancelled.
  const held = new Map<Queue.Queue<string, Error>, ServerEvent.SubscriptionID>()

  const fail = (error: Error) =>
    Effect.sync(() => {
      const current = Array.from(subscribers.keys())
      subscribers.clear()
      for (const subscriber of current) Queue.failCauseUnsafe(subscriber, Cause.fail(error))
    })

  const offer = (subscriber: Queue.Queue<string, Error>, encoded: string) => {
    if (Queue.offerUnsafe(subscriber, encoded)) return
    subscribers.delete(subscriber)
    Queue.failCauseUnsafe(subscriber, Cause.fail(new SubscriberOverflowError({ capacity })))
  }

  const publish = Effect.fnUntraced(function* (event: Event.Payload) {
    if (!isOpenCodeEvent(event)) return
    let encoded: string | undefined
    for (const [subscriber, { types }] of subscribers) {
      if (types && !types.has(event.type)) continue
      encoded ??= yield* Effect.try({
        try: () => render(event),
        catch: (cause) => new EncodingError({ eventID: event.id, eventType: event.type, cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("Failed to encode public event", {
            eventID: error.eventID,
            eventType: error.eventType,
            cause: error.cause,
          }).pipe(Effect.andThen(fail(error)), Effect.as(undefined)),
        ),
      )
      if (encoded === undefined) return
      offer(subscriber, encoded)
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  return Service.of({
    subscribe: (types) =>
      Effect.gen(function* () {
        // ACF: CP-int-017. The release ends delivery and the listing together, when the subscription's scope closes.
        const { queue, subscription } = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* Queue.dropping<string, Error>(capacity)
            const subscription = ServerEvent.SubscriptionID.create()
            subscribers.set(queue, { subscription, types: types?.length ? new Set(types) : undefined })
            held.set(queue, subscription)
            return { queue, subscription }
          }),
          ({ queue }) =>
            Effect.sync(() => {
              subscribers.delete(queue)
              held.delete(queue)
            }).pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid),
        )
        // Upstream #63998: the stream's address, which extensions get. ACF: never the listed subscription ID above.
        const id = crypto.randomUUID()
        // An extension never fails the stream: an event it cannot encode is dropped, and a failed `open` only loses
        // that extension's events for this stream.
        const send = (event: OpenCodeEvent) =>
          Effect.suspend(() => {
            if (!subscribers.has(queue)) return Effect.void
            return Effect.try(() => render(event)).pipe(
              Effect.flatMap((encoded) => Effect.sync(() => offer(queue, encoded))),
              Effect.catchCause((cause) =>
                Effect.logError("Failed to encode extension event", { type: event.type, cause }),
              ),
            )
          })
        const scope = yield* Scope.Scope
        yield* Effect.forEach(
          options?.extensions ?? [],
          (extension) =>
            Effect.gen(function* () {
              const child = yield* Scope.fork(scope)
              yield* extension.open(id, send).pipe(
                Scope.provide(child),
                Effect.catchCause((cause) =>
                  Effect.logError("Event stream extension failed", { cause }).pipe(
                    Effect.andThen(Scope.close(child, Exit.void)),
                  ),
                ),
              )
            }),
          { discard: true },
        )
        return { id, subscription, events: Stream.fromQueue(queue) } satisfies Subscription
      }),
    live: Effect.sync(() => Array.from(held.values())),
  })
})

export const layer = <R>(...extensions: ReadonlyArray<Effect.Effect<Extension, never, R>>) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* make(bus.listen, { extensions: yield* Effect.all(extensions) })
    }),
  )
