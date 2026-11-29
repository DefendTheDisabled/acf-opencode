export * as ContextPrepare from "./prepare.js"

import { Context, Effect, Exit, Layer, Option } from "effect"
import type { GenerationOptions, LLMRequest } from "@opencode/ai/effect"
import type { Boundary, FloorOutcome, PreRenderFacts, Reading, Sources } from "@opencode/plugin/effect/acf-context"
import type { SessionMessage } from "@opencode/schema/session-message"
import { makeLocationNode, tags } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { SessionStore } from "../../session/store.js"
import { CacheHold } from "../cache-hold/service.js"
import { CacheHoldInvalidation } from "../cache-hold/invalidation.js"
import { resolveCacheAnchor, type CacheAnchorKey } from "./cache-anchor.js"
import { ContextCommit } from "./commit.js"
import { ContextFigure } from "./figure.js"
import { ContextFloor } from "./floor.js"
import { ContextHooks } from "./hooks.js"
import type { ContextLoad } from "./load.js"
import { ContextOwners } from "./owners.js"
import { ContextOverflow } from "./overflow.js"
import { ContextReadings } from "./readings.js"
import { ContextStore } from "./store.js"

export type Facts = Omit<PreRenderFacts, "revision" | "reading">
/** Runner-owned preparation state. It holds no copy of the request or of stored history. */
export interface Attempt {
  readonly facts: Facts & { readonly reading?: Reading }
  readonly presentation: ContextLoad.Presentation
  readonly assistantMessageID: SessionMessage.ID
  readonly attempt: number
  readonly boundary?: Boundary
  readonly disabled?: boolean
  readonly floor?: FloorOutcome
  readonly refresh: Effect.Effect<void>
  projected?: number
}
export interface Observation {
  readonly request?: LLMRequest
  readonly rerender?: FloorOutcome
  readonly cacheAnchor?: CacheAnchorKey
}
export interface Interface {
  readonly before: (input: Facts) => Effect.Effect<Reading | undefined>
  readonly observe: (
    input: Attempt,
    request: LLMRequest,
    sources: Sources,
    refit?: (figure: number, separate?: boolean) => number,
    initial?: number,
    carried?: boolean,
  ) => Effect.Effect<Observation>
  readonly late: (input: Attempt, rejected: unknown) => Effect.Effect<FloorOutcome | undefined>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/acf/ContextPrepare") {}

// Keep graph wiring outside the operations so the frozen scenarios exercise these same operations on native DBs.
export const make = Effect.fn("ContextPrepare.make")(function* (
  commits: ContextCommit.Interface,
  figures: Pick<ContextFigure.Interface, "get" | "set">,
) {
  const db = (yield* Database.Service).db
  const owners = yield* ContextOwners.Service
  const hooks = yield* ContextHooks.Service
  const store = yield* ContextStore.Service
  return Service.of({
    late: (input, rejected) =>
      Effect.gen(function* () {
        const state = yield* store.session(input.facts.sessionID)
        if (!state?.owner || !owners.allowed(state)) return
        const status = owners.status(state)
        if (status !== "active" && status !== "failing") return
        const owner = owners.get(state.owner)
        if (!owner) return
        const projected = input.projected ?? 0
        const outcome = yield* ContextFloor.run({
          state,
          hooks,
          facts: {
            sessionID: input.facts.sessionID,
            revision: input.presentation.revision,
            tailSeq: input.presentation.tailSeq,
            projected,
            target: projected,
            mode: "late",
            rejected,
            counts: ContextOverflow.counts(rejected, input.facts.capacity.input),
          },
          commit: (batch) =>
            commits.commit(
              owner.caller,
              input.facts.sessionID,
              { ...batch, author: { kind: "preparation" } },
              input.presentation.tailSeq,
            ),
        })
        if (outcome.accepted === "none")
          yield* Effect.logWarning("context late floor committed nothing", {
            sessionID: input.facts.sessionID,
            rejected: outcome.rejected,
          })
        return outcome
      }),
    before: (input) =>
      Effect.gen(function* () {
        if (!owners.registered()) return
        // The runner resolved ownership once for this load. Failed owns must wait for the NEXT load, not retry here.
        const enrolled = yield* store.session(input.sessionID)
        if (!enrolled?.owner || !owners.allowed(enrolled) || !owners.get(enrolled.owner)) return
        yield* hooks.reconcile(enrolled)
        const state = yield* store.session(input.sessionID)
        if (!state) return
        const reading = yield* ContextReadings.latest(db, input.sessionID)
        yield* hooks.call(state, "preRender", (owner) =>
          owner.preRender({ ...input, revision: state.revision, reading }),
        )
        return reading
      }),
    observe: (input, request, sources, refit, initial, carried) =>
      Effect.gen(function* () {
        const state = input.presentation.state
        const facts = { ...input.facts, revision: input.presentation.revision }
        const projected = yield* hooks.call(state, "project", (owner) =>
          owner.project({
            ...facts,
            assistantMessageID: input.assistantMessageID,
            attempt: input.attempt,
            request,
            sources,
          }),
        )
        if (Option.isSome(projected) && projected.value.overTrigger === false) owners.reset(facts.sessionID, "floor")
        const f = Option.isSome(projected) ? projected.value.figure : 0
        // A figure that is not finite and positive is no figure (0, unknown); the gauge then shows upstream's.
        const figure = Number.isFinite(f) && f > 0 ? f : 0
        input.projected = Option.isSome(projected) ? figure : undefined
        const floor =
          Option.isSome(projected) && projected.value.overTrigger && !input.disabled
            ? yield* Effect.sync(() => ContextCommit.openFloor(facts.sessionID)).pipe(
                Effect.andThen(
                  ContextFloor.run({
                    state,
                    hooks,
                    facts: {
                      sessionID: facts.sessionID,
                      revision: facts.revision,
                      projected: figure,
                      tailSeq: input.presentation.tailSeq,
                      mode: "prepare",
                    },
                    commit: (batch) => {
                      const owner = state.owner && owners.get(state.owner)
                      return owner
                        ? commits.commit(
                            owner.caller,
                            facts.sessionID,
                            { ...batch, author: { kind: "preparation" } },
                            input.presentation.tailSeq,
                            { floor: true },
                          )
                        : Effect.succeed({ ok: false, rejected: [{ code: "not-owner" }] } as const)
                    },
                  }),
                ),
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) || exit.value.accepted === "none"
                    ? Effect.sync(() => ContextCommit.closeFloor(facts.sessionID))
                    : Effect.void,
                ),
              )
            : undefined
        if (floor && floor.accepted !== "none") return { rerender: floor }
        const cacheAnchor = Option.isSome(projected)
          ? resolveCacheAnchor(projected.value.cacheAnchor, request.messages, sources)
          : undefined
        const current = request.generation
        const separate = Option.isSome(projected) && projected.value.outputBudget === "separate"
        // A later fix of ignored agent.request.body must bind caps via model.limit.output or a wire override,
        // so they remain binding over this refit (CP-097 §17.38).
        const limit =
          refit && figure > 0 && current?.maxTokens !== undefined
            ? !carried && current.maxTokens === initial
              ? refit(figure, separate)
              : Math.min(current.maxTokens, refit(figure, separate))
            : current?.maxTokens
        // These values are already validated; schema constructors would rebuild their request/stop arrays.
        const fitted =
          limit !== current?.maxTokens
            ? Object.assign(Object.create(Object.getPrototypeOf(request)) as LLMRequest, request, {
                generation: Object.assign(Object.create(Object.getPrototypeOf(current)) as GenerationOptions, current, {
                  maxTokens: limit,
                }),
              })
            : request
        yield* input.refresh
        yield* ContextReadings.bind(db, {
          sessionID: facts.sessionID,
          assistantMessageID: input.assistantMessageID,
          revision: facts.revision,
          attempt: input.attempt,
        })
        yield* hooks.call(state, "prepared", (owner) =>
          owner.prepared({
            sessionID: facts.sessionID,
            assistantMessageID: input.assistantMessageID,
            attempt: input.attempt,
            revision: facts.revision,
            boundary: input.boundary ?? facts.model,
            population: input.presentation.population,
            intervals: input.presentation.intervals,
            request: fitted,
            floor: input.floor ?? floor,
          }),
        )
        if (Option.isSome(projected))
          yield* figures.set(facts.sessionID, {
            figure,
            limit: facts.capacity.input,
            status: owners.status(state),
          })
        return cacheAnchor ? { request: fitted, cacheAnchor } : { request: fitted }
      }),
  })
})

export const node: LayerNode.Provider<Service, never, typeof tags.values.location> = makeLocationNode({
  service: Service,
  deps: [
    Database.node,
    Bus.node,
    ContextStore.node,
    ContextOwners.node,
    ContextHooks.node,
    ContextFigure.node,
    CacheHold.node,
    Location.node,
    LocationServiceMap.node,
    SessionStore.node,
  ],
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      const figures = yield* ContextFigure.Service
      const holds = yield* CacheHold.Service
      const location = yield* Location.Service
      const locations = yield* LocationServiceMap.Service
      const sessions = yield* SessionStore.Service
      const invalidate = CacheHoldInvalidation.make({
        location,
        holds,
        get: (sessionID) =>
          sessions
            .get(sessionID)
            .pipe(
              Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die("Missing context session"))),
            ),
        remote: (ref) => CacheHold.Service.pipe(Effect.provide(locations.get(ref))),
      })
      const commits = yield* ContextCommit.make((sessionID, reason) =>
        invalidate({ sessionID, reason }).pipe(Effect.orDie),
      )
      return yield* make(commits, figures)
    }),
  ),
})
