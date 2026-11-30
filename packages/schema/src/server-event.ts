export * as ServerEvent from "./server-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { optional, statics } from "./schema.js"

/**
 * ACF: CP-int-017. One `/api/event` subscription's identity: 128 random bits, with no credential and no session or
 * location link. Only responses carry it (that stream's `server.connected` frame and server info's live list); no
 * endpoint accepts it as input. A named, unbranded string: clients only compare it.
 */
export const SubscriptionID = Schema.String.check(Schema.isPattern(/^evs_[0-9a-f]{32}$/u)).pipe(
  Schema.annotate({ identifier: "ServerEvent.SubscriptionID" }),
  statics((schema) => ({
    create: () =>
      schema.make(
        "evs_" +
          Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
      ),
  })),
)
export type SubscriptionID = typeof SubscriptionID.Type

export const Connected = Event.ephemeral({
  type: "server.connected",
  schema: {
    // Upstream #63998, moved here from protocol/groups/event.ts so this stays the one owner of the data shape.
    // Optional for clients and fixtures that predate it; the server always sends it.
    // ACF: CP-int-017. A different ID from experimental.subscription below, on purpose: experimental.space.subscribe
    // accepts this one as input, so it is never listed in server info; the subscription ID is listed and never accepted.
    stream: Schema.optional(Schema.String).annotate({
      description: "This stream's random ID, which addresses it, e.g. in experimental.space.subscribe.",
    }),
    // ACF: CP-int-017. Optional at every level: clients built before it decode the frame and ignore the key.
    experimental: optional(
      Schema.Struct({
        subscription: optional(SubscriptionID).annotate({
          description:
            "Experimental: may change without compatibility guarantees. This stream's own subscription ID, listed in server info's experimental.eventStreamIDs while the stream is open.",
        }),
      }),
    ),
  },
})
export const Disposed = Event.ephemeral({ type: "global.disposed", schema: {} })

export const Definitions = Event.inventory(Connected, Disposed)
