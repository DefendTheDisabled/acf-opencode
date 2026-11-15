export * as PermissionTemporary from "./temporary.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Permission } from "@opencode/schema/permission"
import type { Location } from "@opencode/schema/location"
import type { Session } from "@opencode/schema/session"
import { LocationServiceMap } from "../location-service-map.js"

export interface Grants {
  readonly has: () => boolean
  readonly list: (rootID: Session.ID) => ReadonlyArray<Permission.Temporary>
  readonly remove: (rootID: Session.ID, id: Permission.ID) => boolean
  readonly add: (rootID: Session.ID, action: string, resources: ReadonlyArray<string>, created: number) => void
}

export class Service extends Context.Service<Service, { readonly at: (location: Location.Ref) => Grants }>()(
  "@opencode/PermissionTemporary",
) {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const locations = new Map<string, Map<Session.ID, Map<Permission.ID, Permission.Temporary>>>()
    yield* Effect.addFinalizer(() => Effect.sync(() => locations.clear()))
    return Service.of({
      at: (location) => {
        // A stable placement key survives graph rebuilds; never retain the Location or its service graph.
        const key = JSON.stringify(LocationServiceMap.canonical(location))
        return {
          has: () => !!locations.get(key)?.size,
          list: (rootID) => Array.from(locations.get(key)?.get(rootID)?.values() ?? []),
          remove: (rootID, id) => {
            const roots = locations.get(key)
            const rows = roots?.get(rootID)
            if (!rows?.delete(id)) return false
            if (!rows.size) roots?.delete(rootID)
            if (!roots?.size) locations.delete(key)
            return true
          },
          add: (rootID, action, resources, created) => {
            const roots = locations.get(key) ?? new Map<Session.ID, Map<Permission.ID, Permission.Temporary>>()
            const rows = roots.get(rootID) ?? new Map<Permission.ID, Permission.Temporary>()
            for (const resource of resources) {
              if (Array.from(rows.values()).some((row) => row.action === action && row.resource === resource)) continue
              const id = Permission.ID.create()
              rows.set(id, { id, rootID, action, resource, time: { created } })
            }
            if (!rows.size) return
            roots.set(rootID, rows)
            locations.set(key, roots)
          },
        }
      },
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
