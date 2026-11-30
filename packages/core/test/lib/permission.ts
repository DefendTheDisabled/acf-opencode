import { Permission } from "@opencode/core/permission"
import { Effect, Layer } from "effect"

export const defaultTemporary: Permission.Interface["temporary"] = {
  list: () => Effect.die("unexpected temporary.list"),
  remove: () => Effect.die("unexpected temporary.remove"),
}

export const permissionLayer = (overrides: Partial<Permission.Interface> = {}) =>
  Layer.mock(Permission.Service, {
    close: Effect.void,
    nested: () => Effect.void,
    ...overrides,
    // ACF: CP-ocp-107 restart-scoped approvals.
    temporary: overrides.temporary ?? defaultTemporary,
  })

export const permissionService = (overrides: Partial<Permission.Interface> = {}) =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* Permission.Service
    }).pipe(Effect.provide(permissionLayer(overrides))),
  )
