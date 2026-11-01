export * as ContextFigure from "./figure.js"

import { Context, Effect, Layer, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../../bus.js"
import { Location } from "../../location.js"

/** Live observation only: never part of the durable context log or its revision. */
export const Updated = Bus.ephemeral({
  type: "context.figure",
  schema: {
    sessionID: Session.ID,
    figure: Schema.Number,
    limit: Schema.Number,
    status: Schema.Literals(["active", "absent", "incompatible", "failing", "released"]),
  },
})
export type Value = Omit<typeof Updated.data.Type, "sessionID">

export interface Interface {
  readonly get: (sessionID: Session.ID) => Value | undefined
  readonly set: (sessionID: Session.ID, value: Value) => Effect.Effect<void>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextFigure") {}

export const make = Effect.fn("ContextFigure.make")(function* () {
  const bus = yield* Bus.Service
  const location = yield* Location.Service
  const figures = new Map<Session.ID, Value>()
  return Service.of({
    get: (sessionID) => figures.get(sessionID),
    set: (sessionID, value) =>
      Effect.gen(function* () {
        figures.set(sessionID, value)
        yield* bus.publish(Updated, { sessionID, ...value }, { location })
      }),
  })
})

export const node = makeLocationNode({
  service: Service,
  deps: [Bus.node, Location.node],
  layer: Layer.effect(Service, make()),
})
