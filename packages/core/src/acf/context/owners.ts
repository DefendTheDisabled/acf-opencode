export * as ContextOwners from "./owners.js"

import { Context, Effect, Layer, Option, Schema, Scope } from "effect"
import {
  CONTEXT_API_FEATURES,
  CONTEXT_API_VERSION,
  type OwnerHooks,
  type RegisterInput,
  type Registration,
} from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Bus } from "../../bus.js"
import { ContextStore } from "./store.js"
import { ContextInvoke } from "./invoke.js"

export interface EnrollmentInput {
  readonly sessionID: Session.ID
  readonly parentID: Session.ID | undefined
  readonly agent: Agent.ID
  readonly model: Model.Ref
}
export type EnrollmentResult = ContextStore.SessionState | undefined
export type Status = "active" | "absent" | "incompatible" | "failing"
export type Mode = "managed" | "native"
type NoticeEpisode = { readonly status: Exclude<Status, "active">; readonly reason: string; readonly mark: number }
export interface Owner {
  readonly caller: string
  readonly input: RegisterInput
  readonly source?: string
}
export interface Decision {
  readonly owner: Owner
  /** None is a failed predicate, never a decline. */
  readonly answer: Option.Option<boolean>
  /** Recheck after any presentation read, immediately before publishing a handover. */
  readonly current: () => boolean
}
export class ContextApiIncompatible extends Schema.TaggedError<ContextApiIncompatible>()("ContextApiIncompatible", {
  core: Schema.Int,
  plugin: Schema.Int,
  missing: Schema.optional(Schema.Array(Schema.String)),
}) {}
export class ContextOwnerMismatch extends Schema.TaggedError<ContextOwnerMismatch>()("ContextOwnerMismatch", {
  caller: Schema.String,
  owner: Schema.String,
}) {}
export class ContextOwnerConflict extends Schema.TaggedError<ContextOwnerConflict>()("ContextOwnerConflict", {
  owner: Schema.String,
  current: Schema.String,
}) {}
export interface Interface {
  readonly register: (
    caller: string,
    input: RegisterInput,
    source?: string,
  ) => Effect.Effect<Registration, ContextApiIncompatible | ContextOwnerMismatch | ContextOwnerConflict, Scope.Scope>
  readonly registered: () => boolean
  readonly current: () => Owner | undefined
  readonly get: (owner: string) => Owner | undefined
  /** Import enrollment selects the registered plugin caller directly; it runs outside a serving request. */
  readonly forCaller: (caller: string) => Owner | undefined
  readonly owned: (caller: string, owner: string) => boolean
  readonly status: (state: EnrollmentResult, sessionID?: Session.ID) => Status
  readonly mode: (state: EnrollmentResult, sessionID: Session.ID) => Mode
  readonly reason: (sessionID: Session.ID) => string | undefined
  readonly unavailable: (sessionID: Session.ID, reason?: string) => void
  readonly clearNotice: (sessionID: Session.ID) => void
  readonly noticeMark: (sessionID: Session.ID, observed: NoticeEpisode) => number
  readonly allowed: (state: ContextStore.SessionState) => boolean
  /** An external enrollment changes policy inputs even when the session, agent and model stay the same. */
  readonly refresh: (state: EnrollmentResult, sessionID: Session.ID) => void
  readonly decide: (
    input: EnrollmentInput,
    expected?: string,
    enrolling?: boolean,
    takeover?: () => boolean,
  ) => Effect.Effect<Decision | undefined>
  readonly takenOver: (input: EnrollmentInput, owner: Owner, seq: number) => void
  readonly failed: (sessionID: Session.ID, hook: keyof OwnerHooks) => void
  readonly succeeded: (sessionID: Session.ID, hook: keyof OwnerHooks) => void
  /** Clear a hook's consecutive count without settling the hook or the owns predicate. */
  readonly reset: (sessionID: Session.ID, hook: keyof OwnerHooks) => void
  /** At M1b's pre-render load point, before choosing raw versus presented history. */
  readonly enroll: (input: EnrollmentInput) => Effect.Effect<EnrollmentResult>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextOwners") {}

const answerKey = (input: EnrollmentInput) =>
  JSON.stringify([input.agent, input.model.providerID, input.model.id, input.model.variant])
// Only takeover permission needs a unique witness. Ordinary owns answers stay simple booleans.
type CachedAnswer = boolean | { readonly value: true }
const answerValue = (answer: CachedAnswer | undefined) => (typeof answer === "object" ? answer.value : answer)

// Plugin activations (and their captured hooks) belong to a Location, not the global database graph.
export const make = Effect.fn("ContextOwners.make")(function* () {
  const store = yield* ContextStore.Service
  const bus = yield* Bus.Service
  const slot: { owner?: Owner } = {}
  const incompatible = new Set<string>()
  const answers = new Map<Session.ID, Map<string, CachedAnswer>>()
  const enrollments = new Map<Session.ID, number | undefined>()
  const last = new Map<Session.ID, boolean>()
  const gated = new Set<Session.ID>()
  const reasons = new Map<Session.ID, string>()
  const episodes = new Map<Session.ID, NoticeEpisode>()
  // owns keeps its immediate failure bit; the five owner hooks have independent consecutive counts.
  const predicates = new Set<Session.ID>()
  const failures = new Map<Session.ID, Map<keyof OwnerHooks, number>>()
  const refresh: Interface["refresh"] = (state, sessionID) => {
    if (!slot.owner && !enrollments.has(sessionID)) return
    const enrollment = state?.enrolledSeq
    if (enrollments.has(sessionID) && enrollments.get(sessionID) !== enrollment) {
      answers.delete(sessionID)
      last.delete(sessionID)
      gated.delete(sessionID)
    }
    enrollments.set(sessionID, enrollment)
  }
  const clear = () => {
    answers.clear()
    enrollments.clear()
    last.clear()
    gated.clear()
    predicates.clear()
    failures.clear()
    reasons.clear()
    episodes.clear()
  }
  const reset: Interface["reset"] = (id, hook) => {
    const session = failures.get(id)
    session?.delete(hook)
    if (session?.size === 0) failures.delete(id)
  }
  const decide: Interface["decide"] = Effect.fn("ContextOwners.decide")(function* (
    input,
    expected,
    enrolling = false,
    takeover,
  ) {
    const owner = slot.owner
    if (!owner || (expected !== undefined && expected !== owner.input.owner)) return
    const enrollment = enrollments.get(input.sessionID)
    const valid = () =>
      slot.owner === owner && enrollments.get(input.sessionID) === enrollment && (takeover === undefined || takeover())
    const current = Effect.gen(function* () {
      if (!valid()) return false
      // Publication may have committed an import but still be notifying observers before its eager refresh.
      if (enrolling && expected === undefined) refresh(yield* store.session(input.sessionID), input.sessionID)
      return valid()
    })
    const key = answerKey(input)
    const previous = answers.get(input.sessionID)?.get(key)
    // A previous decision may suppress another decline, but cannot authorize transfer. This call also uses
    // enrolled-time deadline semantics: only normal enrollment and same-owner return accept a late boolean.
    const cached = takeover && answerValue(previous) === true ? undefined : previous
    const answer =
      cached === undefined
        ? yield* ContextInvoke.call({
            sessionID: input.sessionID,
            owner: owner.input.owner,
            hook: "owns",
            enrolling,
            current: () => current,
            failed: () => {
              predicates.add(input.sessionID)
              reasons.set(input.sessionID, `${owner.input.owner} owns failed; it will be retried on the next load`)
            },
            succeeded: () => void predicates.delete(input.sessionID),
            run: () =>
              owner.input
                .owns(input.sessionID, input.agent, input.model, { parentID: input.parentID })
                .pipe(
                  Effect.flatMap((answer) =>
                    typeof answer === "boolean"
                      ? Effect.succeed(answer)
                      : Effect.die(new Error("Context owner owns must return a boolean")),
                  ),
                ),
          })
        : Option.some(answerValue(cached)!)
    if (cached !== undefined && !(yield* current)) return
    if (!valid()) return
    const settled: CachedAnswer | undefined = Option.isSome(answer)
      ? (cached ?? (takeover && answer.value ? { value: true } : answer.value))
      : undefined
    if (settled !== undefined) {
      const session = answers.get(input.sessionID) ?? new Map<string, CachedAnswer>()
      session.set(key, settled)
      answers.set(input.sessionID, session)
      last.set(input.sessionID, answerValue(settled)!)
    } else if (takeover && answerValue(previous) === true && answers.get(input.sessionID)?.get(key) === previous) {
      answers.get(input.sessionID)?.delete(key)
    }
    if (Option.isNone(answer)) last.delete(input.sessionID)
    // This is runtime-only. Even a cached answer must update the gate after a different input was resolved.
    if (Option.isNone(answer) || answer.value) gated.add(input.sessionID)
    else gated.delete(input.sessionID)
    return {
      owner,
      answer,
      current: () => {
        const saved = answers.get(input.sessionID)?.get(key)
        return (
          valid() &&
          settled !== undefined &&
          (takeover ? saved === settled : answerValue(saved) === answerValue(settled))
        )
      },
    }
  })
  const service: Interface = {
    register: (caller, input, source) =>
      Effect.gen(function* () {
        const scope = yield* Scope.Scope
        if (scope.state._tag === "Closed")
          return yield* Effect.die(new Error("Cannot register a context owner in a closed activation"))
        if (input.owner !== caller) return yield* new ContextOwnerMismatch({ caller, owner: input.owner })
        if (slot.owner && slot.owner.caller !== caller) {
          const error = new ContextOwnerConflict({ owner: input.owner, current: slot.owner.input.owner })
          yield* Effect.logError("context-owner registration conflict", { ...error })
          return yield* error
        }
        const missing = (input.requires ?? []).filter((feature) => !CONTEXT_API_FEATURES.includes(feature))
        if (input.api !== CONTEXT_API_VERSION || missing.length) {
          incompatible.add(input.owner)
          return yield* new ContextApiIncompatible({
            core: CONTEXT_API_VERSION,
            plugin: input.api,
            ...(input.api === CONTEXT_API_VERSION ? { missing } : {}),
          })
        }
        clear()
        const owner: Owner = { caller, input, ...(source === undefined ? {} : { source }) }
        slot.owner = owner
        incompatible.delete(input.owner)
        const dispose = Effect.sync(() => {
          if (slot.owner !== owner) return
          slot.owner = undefined
          clear()
        })
        yield* Effect.addFinalizer(() => dispose)
        return { dispose: () => dispose }
      }).pipe(Effect.uninterruptible),
    registered: () => slot.owner !== undefined,
    current: () => slot.owner,
    get: (id) => (slot.owner?.input.owner === id ? slot.owner : undefined),
    forCaller: (caller) => (slot.owner?.caller === caller ? slot.owner : undefined),
    owned: (caller, id) => slot.owner?.caller === caller && slot.owner.input.owner === id,
    status: (state, sessionID = state?.sessionID) =>
      (sessionID !== undefined && store.incompatible?.(sessionID)) ||
      (state !== undefined &&
        (state.apiVersion !== CONTEXT_API_VERSION || state.schemaVersion !== ContextStore.CONTEXT_SCHEMA_VERSION))
        ? "incompatible"
        : !slot.owner || (state?.owner !== undefined && slot.owner.input.owner !== state.owner)
          ? state?.owner && incompatible.has(state.owner)
            ? "incompatible"
            : "absent"
          : sessionID !== undefined &&
              (predicates.has(sessionID) ||
                failures
                  .get(sessionID)
                  ?.values()
                  .some((count) => count >= 2))
            ? "failing"
            : "active",
    mode: (state, sessionID) =>
      state?.owner !== undefined
        ? state.handoverID === undefined
          ? "managed"
          : "native"
        : gated.has(sessionID)
          ? "managed"
          : "native",
    reason: (sessionID) => reasons.get(sessionID),
    unavailable: (sessionID, reason) =>
      reason === undefined ? void reasons.delete(sessionID) : void reasons.set(sessionID, reason),
    clearNotice: (id) => void episodes.delete(id),
    noticeMark: (id, observed) => {
      const episode = episodes.get(id)
      if (episode?.status === observed.status && episode.reason === observed.reason) return episode.mark
      episodes.set(id, observed)
      return observed.mark
    },
    allowed: (state) => {
      // Post-import lifecycle facts may arrive before the next runner load. The old decline no longer applies.
      refresh(state, state.sessionID)
      return state.handoverID === undefined && last.get(state.sessionID) !== false
    },
    refresh,
    decide,
    takenOver: (input, owner, seq) => {
      if (slot.owner !== owner) return
      const id = input.sessionID
      // Only this accepted answer belongs to the new tenure. Notifications may have refreshed the enrollment
      // before publish returns, so rebind it even if that refresh already cleared the old cache.
      enrollments.set(id, seq)
      answers.set(id, new Map([[answerKey(input), true]]))
      last.set(id, true)
      gated.add(id)
      predicates.delete(id)
      failures.delete(id)
      reasons.delete(id)
      episodes.delete(id)
    },
    failed: (id, hook) => {
      const session = failures.get(id) ?? new Map<keyof OwnerHooks, number>()
      session.set(hook, (session.get(hook) ?? 0) + 1)
      failures.set(id, session)
    },
    reset,
    succeeded: (id, hook) => {
      predicates.delete(id)
      reset(id, hook)
    },
    enroll: Effect.fn("ContextOwners.enroll")(function* (input) {
      if (!slot.owner) return
      const state = yield* store.session(input.sessionID)
      refresh(state, input.sessionID)
      const decision = yield* decide(input, state?.owner, !state?.owner || state.handoverID !== undefined)
      // An import can enroll while owns is pending. Do not return its obsolete no-owner snapshot as native.
      if (enrollments.get(input.sessionID) !== state?.enrolledSeq) return yield* store.session(input.sessionID)
      if (!decision || Option.isNone(decision.answer) || !decision.answer.value || !decision.current()) return state
      const owner = decision.owner
      if (!state?.owner || state.handoverID !== undefined || owner.source !== state.ownerSource) {
        yield* bus.publish(AcfContextEvent.Enrolled, {
          sessionID: input.sessionID,
          owner: owner.input.owner,
          api: owner.input.api,
          template: owner.input.labels ?? null,
          source: owner.source ?? null,
        })
        const enrolled = yield* store.session(input.sessionID)
        // This decision authorized enrollment/return: retain it, unlike an external import enrollment.
        if (slot.owner === owner) enrollments.set(input.sessionID, enrolled?.enrolledSeq)
        return enrolled
      }
      return state
    }),
  }
  return Service.of(service)
})

export const node = makeLocationNode({
  service: Service,
  deps: [ContextStore.node, Bus.node],
  layer: Layer.effect(Service, make()),
})
