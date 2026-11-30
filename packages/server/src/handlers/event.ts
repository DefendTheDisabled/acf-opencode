import { Event } from "@opencode/schema/event"
import { Effect, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { EventFeed } from "../event-feed"

export const EventHandler = HttpApiBuilder.group(Api, "server.event", (handlers) =>
  Effect.gen(function* () {
    const feed = yield* EventFeed.Service
    return handlers.handleRaw("event.subscribe", (ctx) =>
      Effect.gen(function* () {
        // The first frame names this stream twice: `stream`, upstream's address (#63998, the subscription's `id`), which
        // experimental.space.subscribe accepts; and ACF: CP-int-017's experimental.subscription, the stream's own
        // subscription ID, which server info lists while it is open. The subscription's scope is the body stream's, so
        // the ID leaves the list once the stream has ended. test/event-stream-ids.test.ts pins these wire names.
        const output = Stream.unwrap(
          feed.subscribe(ctx.query.types).pipe(
            Effect.map((subscription) =>
              Stream.make(
                EventFeed.frame({
                  id: Event.ID.create(),
                  type: "server.connected",
                  data: { stream: subscription.id, experimental: { subscription: subscription.subscription } },
                } as const),
              ).pipe(Stream.concat(subscription.events)),
            ),
          ),
        )
        const heartbeat = Stream.tick("15 seconds").pipe(Stream.map(() => ": heartbeat\n\n"))
        return HttpServerResponse.stream(
          output.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
          {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          },
        )
      }),
    )
  }),
)
