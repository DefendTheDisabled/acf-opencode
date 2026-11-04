export * as ContextCompactionGate from "./gate.js"

import { Effect } from "effect"
import type { Session } from "@opencode/schema/session"
import type { ContextOwners } from "./owners.js"
import type { ContextStore } from "./store.js"

export const MESSAGE = "/compact is disabled while a context-management plugin is active."
export const make = (owners: ContextOwners.Interface, store: ContextStore.Interface) => ({
  managed: Effect.fn("ContextCompactionGate.managed")(function* (
    sessionID: Session.ID,
    state?: ContextStore.SessionState,
  ) {
    return owners.mode(state ?? (yield* store.session(sessionID)), sessionID) === "managed"
  }),
})
