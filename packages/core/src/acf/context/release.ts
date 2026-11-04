export * as ContextRelease from "./release.js"

import { Context, Effect, Layer } from "effect"
import type { ContextDomain } from "@opencode/plugin/effect/acf-context"
import type { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "../../database/database.js"
import { ContextOwners } from "./owners.js"
import { ContextReadings } from "./readings.js"
import { ContextStore } from "./store.js"

export const WARNING =
  "To use compaction instead, remove the context-management plugin from your configuration; each session is handed over at its next use."

export interface Interface extends Pick<ContextDomain, "readings"> {
  readonly status: (sessionID: Session.ID) => Effect.Effect<{
    readonly enrolled: boolean
    readonly owner?: string
    readonly status: ContextOwners.Status
  }>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextRelease") {}
export const make = Effect.fn("ContextRelease.make")(function* () {
  const db = (yield* Database.Service).db
  const store = yield* ContextStore.Service
  const owners = yield* ContextOwners.Service
  return Service.of({
    status: (sessionID) =>
      Effect.gen(function* () {
        const state = yield* store.session(sessionID)
        // P2-1 merge: expose owners.mode(state, sessionID) and pass sessionID to owners.status.
        return {
          enrolled: state?.owner !== undefined,
          ...(state?.owner === undefined ? {} : { owner: state.owner }),
          status: owners.status(state),
        }
      }),
    readings: (sessionID, options) => ContextReadings.read(db, sessionID, options),
  })
})
export const node = makeLocationNode({
  service: Service,
  deps: [Database.node, ContextStore.node, ContextOwners.node],
  layer: Layer.effect(Service, make()),
})
