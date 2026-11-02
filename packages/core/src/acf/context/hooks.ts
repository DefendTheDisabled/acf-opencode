export * as ContextHooks from "./hooks.js"

import { Cause, Context, Effect, Layer, Option, Stream, type Scope } from "effect"
import { HOOK_BUDGETS, type LifecycleEvent, type OwnerHooks } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { Session } from "@opencode/schema/session"
import { Bus } from "../../bus.js"
import { Location } from "../../location.js"
import { SessionEvent } from "../../session/event.js"
import { ContextOwners } from "./owners.js"
import { ContextStore } from "./store.js"
import { ContextLifecycle } from "./lifecycle.js"

export interface Interface {
  /** M2a uses this wrapper for preRender/project/floor/prepared; None means unavailable, failed or timed out. */
  readonly call: <A>(
    state: ContextStore.SessionState,
    hook: keyof OwnerHooks,
    run: (hooks: OwnerHooks) => Effect.Effect<A>,
  ) => Effect.Effect<Option.Option<A>>
  readonly lifecycle: (event: LifecycleEvent) => Effect.Effect<void>
  /** Call before the next preRender. A failed reconcile stays pending; success clears only that pending fact. */
  readonly reconcile: (state: ContextStore.SessionState) => Effect.Effect<void>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextHooks") {}

export const make = Effect.fn("ContextHooks.make")(function* (): Effect.fn.Return<
  Interface,
  never,
  ContextOwners.Service | ContextStore.Service | Bus.Service | Scope.Scope
> {
  const owners = yield* ContextOwners.Service
  const store = yield* ContextStore.Service
  const bus = yield* Bus.Service
  const pending = new Set<Session.ID>()
  const call: Interface["call"] = (state, hook, run) =>
    Effect.gen(function* () {
      const owner = state.owner === undefined ? undefined : owners.get(state.owner)
      if (!owner || (state.releasedSeq !== undefined && hook !== "lifecycle")) return Option.none()
      const started = performance.now()
      const result = yield* Effect.suspend(() => run(owner.input.hooks)).pipe(
        Effect.timeoutOption(HOOK_BUDGETS[hook]),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
          owners.failed(state.sessionID)
          return Effect.logWarning("context-owner hook failed", {
            sessionID: state.sessionID,
            owner: state.owner,
            hook,
            cause,
          }).pipe(Effect.as(Option.none()))
        }),
      )
      if (Option.isSome(result)) {
        const elapsed = performance.now() - started
        if (elapsed > HOOK_BUDGETS[hook]) {
          yield* Effect.logWarning("context-owner hook over budget", {
            sessionID: state.sessionID,
            owner: state.owner,
            hook,
            budget: HOOK_BUDGETS[hook],
            elapsed,
          })
          if (hook === "preRender") return result
        }
        owners.succeeded(state.sessionID)
        return result
      }
      // A cold preRender may keep working in a Promise after its budget. Slow is not inactive.
      if (hook !== "preRender") owners.failed(state.sessionID)
      if (hook === "lifecycle") pending.add(state.sessionID)
      yield* Effect.logWarning("context-owner hook unavailable", {
        sessionID: state.sessionID,
        owner: state.owner,
        hook,
        budget: HOOK_BUDGETS[hook],
      })
      return result
    })
  const lifecycle: Interface["lifecycle"] = (event) =>
    Effect.gen(function* () {
      const state = yield* store.session(event.sessionID)
      if (state && (state.releasedSeq === undefined || event.type === "release"))
        yield* call(state, "lifecycle", (hooks) => hooks.lifecycle(event))
    })
  yield* bus
    .subscribe([
      SessionEvent.Forked,
      SessionEvent.RevertEvent.Committed,
      SessionEvent.Compaction.Ended,
      AcfContextEvent.Retired,
    ])
    .pipe(
      Stream.runForEach((event) =>
        Effect.suspend(() => {
          if (event.type === AcfContextEvent.Retired.type) {
            const data = event.data
            if (data.reason !== "content-changed") return Effect.void
            return lifecycle({ type: "retired", sessionID: data.sessionID, ids: data.ids, reason: data.reason })
          }
          const value = ContextLifecycle.fact(event)
          return value && value.type !== "retired" ? lifecycle(value) : Effect.void
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
            owners.failed(event.data.sessionID)
            pending.add(event.data.sessionID)
            return Effect.logError("context lifecycle delivery failed", {
              eventID: event.id,
              eventType: event.type,
              cause,
            })
          }),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  return Service.of({
    call,
    lifecycle,
    reconcile: (state) =>
      Effect.gen(function* () {
        if (state.releasedSeq !== undefined) {
          pending.delete(state.sessionID)
          return
        }
        if (!pending.delete(state.sessionID)) return
        const result = yield* call(state, "lifecycle", (hooks) =>
          hooks.lifecycle({ type: "reconcile", sessionID: state.sessionID }),
        )
        if (Option.isNone(result)) pending.add(state.sessionID)
      }),
  })
})

export const node = makeLocationNode({
  service: Service,
  deps: [ContextOwners.node, ContextStore.node, Bus.node, Location.node],
  layer: Layer.effect(Service, make()),
})
