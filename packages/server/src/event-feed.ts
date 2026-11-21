export * as EventFeed from "./event-feed"

import { Bus } from "@opencode/core/bus"
import { Event } from "@opencode/schema/event"
import { ServerEvent } from "@opencode/schema/server-event"
import { isOpenCodeEvent, type OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Cause, Context, Effect, Layer, Queue, Schema, Scope, Stream } from "effect"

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

/** ACF: CP-int-017. A subscription and its random ID, which `live` lists for as long as the subscription is held. */
export interface Subscription {
  readonly id: ServerEvent.SubscriptionID
  readonly stream: Stream.Stream<string, Error>
}

export interface Interface {
  readonly subscribe: (types?: ReadonlyArray<string>) => Effect.Effect<Stream.Stream<string, Error>, never, Scope.Scope>
  /** ACF: CP-int-017. `subscribe`, also returning the subscription's ID. */
  readonly open: (types?: ReadonlyArray<string>) => Effect.Effect<Subscription, never, Scope.Scope>
  /**
   * ACF: CP-int-017. The IDs of the subscriptions live at this instant, in one snapshot, so its length is their count.
   * A subscription is listed from when it is opened until its scope is released: after overflow or an encoding failure
   * it gets no further events, but stays listed while its stream drains. Nothing here takes an ID.
   */
  readonly live: Effect.Effect<ReadonlyArray<ServerEvent.SubscriptionID>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/server/EventFeed") {}

export function frame(event: OpenCodeEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

interface Subscriber {
  readonly id: ServerEvent.SubscriptionID
  readonly types: ReadonlySet<string> | undefined
}

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: { readonly capacity?: number; readonly encode?: (event: OpenCodeEvent) => string },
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
      if (Queue.offerUnsafe(subscriber, encoded)) continue
      subscribers.delete(subscriber)
      Queue.failCauseUnsafe(subscriber, Cause.fail(new SubscriberOverflowError({ capacity })))
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  const open = (types?: ReadonlyArray<string>) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<string, Error>(capacity)
        const id = ServerEvent.SubscriptionID.create()
        subscribers.set(queue, { id, types: types?.length ? new Set(types) : undefined })
        held.set(queue, id)
        return { queue, id }
      }),
      ({ queue }) =>
        Effect.sync(() => {
          subscribers.delete(queue)
          held.delete(queue)
        }).pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid),
    ).pipe(Effect.map(({ queue, id }): Subscription => ({ id, stream: Stream.fromQueue(queue) })))

  return Service.of({
    subscribe: (types) => open(types).pipe(Effect.map((subscription) => subscription.stream)),
    open,
    live: Effect.sync(() => Array.from(held.values())),
  })
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    return yield* make(bus.listen)
  }),
)
