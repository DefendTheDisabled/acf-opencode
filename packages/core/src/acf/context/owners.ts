export * as ContextOwners from "./owners.js"

import { Context, type Effect } from "effect"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { ContextStore } from "./store.js"

export interface EnrollmentInput {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
}
/** undefined means unenrolled. A released/reset row is returned, not silently reenrolled. */
export type EnrollmentResult = ContextStore.SessionState | undefined
export interface Interface {
  /** At M1b's pre-render load point, before choosing raw versus presented history. */
  readonly enroll: (input: EnrollmentInput) => Effect.Effect<EnrollmentResult>
}
// Phase-A declaration only. Phase B supplies the layer, node and actual enrollment.
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextOwners") {}
