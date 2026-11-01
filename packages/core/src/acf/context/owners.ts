export * as ContextOwners from "./owners.js"

import { Cause, Context, Effect, Layer, Schema, Scope } from "effect"
import { CONTEXT_API_VERSION, type RegisterInput, type Registration } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Bus } from "../../bus.js"
import { ContextStore } from "./store.js"

export interface EnrollmentInput {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
}
/** A released/reset row is returned, not silently reenrolled; explicit reenroll permits a later claim.
 * undefined means unenrolled or not checked (no registered owner or a cached negative).
 * Status must come from the stored row; the history load reads it independently.
 */
export type EnrollmentResult = ContextStore.SessionState | undefined
export type Status = "active" | "absent" | "incompatible" | "failing" | "released"
export interface Owner {
  readonly caller: string
  readonly input: RegisterInput
}
export class ContextApiIncompatible extends Schema.TaggedError<ContextApiIncompatible>()("ContextApiIncompatible", {
  core: Schema.Int,
  plugin: Schema.Int,
}) {}
export interface Interface {
  readonly register: (
    caller: string,
    input: RegisterInput,
  ) => Effect.Effect<Registration, ContextApiIncompatible, Scope.Scope>
  readonly registered: () => boolean
  readonly get: (owner: string) => Owner | undefined
  /** Import enrollment selects the registered plugin caller directly; it runs outside a serving request. */
  readonly forCaller: (caller: string) => Owner | undefined
  readonly owned: (caller: string, owner: string) => boolean
  readonly status: (state: EnrollmentResult) => Status
  readonly failed: (sessionID: Session.ID) => void
  readonly succeeded: (sessionID: Session.ID) => void
  /** At M1b's pre-render load point, before choosing raw versus presented history. */
  readonly enroll: (input: EnrollmentInput) => Effect.Effect<EnrollmentResult>
  readonly reenroll: (
    sessionID: Session.ID,
  ) => Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly reason: "not-released" }>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextOwners") {}

// Plugin activations (and their captured hooks) belong to a Location, not the global database graph.
export const make = Effect.fn("ContextOwners.make")(function* () {
  const store = yield* ContextStore.Service
  const bus = yield* Bus.Service
  const owners = new Map<string, Owner>()
  const incompatible = new Set<string>()
  const negative = new Set<string>()
  const generation = { value: 0 }
  const clear = () => {
    negative.clear()
    generation.value++
  }
  const failures = new Set<Session.ID>()
  return Service.of({
    register: (caller, input) =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope
        if (scope.state._tag === "Closed")
          return yield* Effect.die(new Error("Cannot register a context owner in a closed activation"))
        clear()
        if (input.api !== CONTEXT_API_VERSION) {
          incompatible.add(input.owner)
          return yield* new ContextApiIncompatible({ core: CONTEXT_API_VERSION, plugin: input.api })
        }
        const owner: Owner = { caller, input }
        owners.set(input.owner, owner)
        incompatible.delete(input.owner)
        const dispose = Effect.sync(() => {
          if (owners.get(input.owner) === owner) owners.delete(input.owner)
          clear()
        })
        yield* Effect.addFinalizer(() => dispose)
        return { dispose: () => dispose }
      }).pipe(Effect.uninterruptible),
    registered: () => owners.size > 0,
    get: (id) => owners.get(id),
    forCaller: (caller) => [...owners.values()].find((owner) => owner.caller === caller),
    owned: (caller, id) => owners.get(id)?.caller === caller,
    status: (state) =>
      state?.releasedSeq !== undefined
        ? "released"
        : !state?.owner || !owners.has(state.owner)
          ? state?.owner && incompatible.has(state.owner)
            ? "incompatible"
            : "absent"
          : failures.has(state.sessionID)
            ? "failing"
            : "active",
    failed: (id) => void failures.add(id),
    succeeded: (id) => void failures.delete(id),
    enroll: Effect.fn("ContextOwners.enroll")(function* (input) {
      if (owners.size === 0) return
      const key = JSON.stringify([input.sessionID, input.agent, input.model])
      if (negative.has(key)) return
      const state = yield* store.session(input.sessionID)
      if (state?.owner !== undefined || state?.releasedSeq !== undefined) return state
      const epoch = generation.value
      const failed = { value: false }
      for (const owner of [...owners.values()]) {
        const owns = yield* Effect.suspend(() => owner.input.owns(input.sessionID, input.agent, input.model)).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
            failed.value = true
            failures.add(input.sessionID)
            return Effect.logWarning("context-owner owns failed", { owner: owner.input.owner, cause }).pipe(
              Effect.as(false),
            )
          }),
        )
        if (!owns || owners.get(owner.input.owner) !== owner) continue
        yield* bus.publish(AcfContextEvent.Enrolled, {
          sessionID: input.sessionID,
          owner: owner.input.owner,
          api: owner.input.api,
          template: owner.input.labels ?? null,
        })
        // Enrolled may be a transactional no-op after another preparation won. Never guess its revision/owner.
        const enrolled = yield* store.session(input.sessionID)
        if (enrolled?.owner === owner.input.owner) failures.delete(input.sessionID)
        return enrolled
      }
      // An exception isn't a cached negative answer: retry a recovered predicate on the next preparation.
      if (!failed.value && generation.value === epoch) negative.add(key)
      return state
    }),
    reenroll: Effect.fn("ContextOwners.reenroll")(function* (sessionID) {
      const state = yield* store.session(sessionID)
      if (state?.releasedSeq === undefined) return { ok: false, reason: "not-released" } as const
      const event = yield* bus.publish(AcfContextEvent.Reenrolled, { sessionID, owner: state.owner! })
      const reset = yield* store.session(sessionID)
      if (reset?.revision !== event.durable.seq) return { ok: false, reason: "not-released" } as const
      clear()
      failures.delete(sessionID)
      return { ok: true } as const
    }),
  })
})

export const node = makeLocationNode({
  service: Service,
  deps: [ContextStore.node, Bus.node],
  layer: Layer.effect(Service, make()),
})
