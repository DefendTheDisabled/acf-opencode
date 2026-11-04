export * as CacheHold from "./service.js"
export { defaults, type Policy } from "./settings.js"

import type { Usage } from "@opencode/ai/effect"
import { Event, type Entry } from "@opencode/schema/config"
import { isDeepStrictEqual } from "node:util"
import type { HttpMiddleware } from "@opencode/ai/route"
import { SessionEvent } from "@opencode/schema/session-event"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Stream } from "effect"
import { HttpClientRequest } from "effect/http"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { SessionSchema } from "../../session/schema.js"
import { CacheHoldPool } from "./pool.js"
import { CacheHoldReplay } from "./replay.js"
import { CacheHoldSettings, defaults, type Policy } from "./settings.js"

export interface Capture {
  readonly request: HttpClientRequest.HttpClientRequest
  readonly middleware: HttpMiddleware
  readonly dispatched: number
  readonly expected: number
  readonly epoch: number
  readonly bytes: number
  readonly generation: number
}

type Wait = { readonly id: number; holds: number; stopped: boolean }
// A session may move while its children run. Only the Job registry's observed zero ends its allowance.
const registries = new WeakMap<Job.Interface, { sequence: number; waits: Map<SessionSchema.ID, Wait> }>()

/** One real attempt, sampled before its context is selected or loaded. */
export interface Attempt {
  readonly capture: (
    request: HttpClientRequest.HttpClientRequest,
    authenticated: Headers,
    middleware: HttpMiddleware,
    dispatched: number,
  ) => Effect.Effect<void>
  readonly accept: (accepted: boolean, usage: Usage | undefined) => Effect.Effect<boolean>
  readonly close: Effect.Effect<void>
}

export interface Interface {
  readonly acquire: (sessionID: SessionSchema.ID) => Effect.Effect<Attempt | undefined, never, Scope.Scope>
  readonly invalidate: (sessionID: SessionSchema.ID, reason?: string) => Effect.Effect<void>
  /** Invalidation stamp, not a context revision: state-only commits leave it alone. */
  readonly epoch: (sessionID: SessionSchema.ID) => number | undefined
  readonly configure: (policy: Policy, reload?: boolean) => Effect.Effect<void>
  readonly endTurn: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly get: (sessionID: SessionSchema.ID) => Capture | undefined
  readonly wait: (sessionID: SessionSchema.ID) => Readonly<Wait> | undefined
  readonly status: () => { readonly generation: number; readonly circuit: boolean; readonly closed: boolean }
  readonly outstanding: (sessionID: SessionSchema.ID) => number
  readonly stats: () => { readonly captures: number; readonly pending: number }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CacheHold") {}

type Pending = Omit<Capture, "expected">
type Flight = { readonly capture: Capture; readonly wait: Wait; fiber?: Fiber.Fiber<void> }
type Session = {
  epoch: number
  current?: Attempt
  capture?: Capture
  attempts: Set<Attempt>
  anchor: number
  flight?: Flight
}
const invalidations = [
  SessionEvent.Compaction.Started,
  SessionEvent.Compaction.Ended,
  SessionEvent.RevertEvent.Staged,
  SessionEvent.RevertEvent.Committed,
  SessionEvent.RevertEvent.Cleared,
  SessionEvent.InstructionsUpdated,
  SessionEvent.InstructionsRebaselined,
  SessionEvent.InstructionsRefreshed,
  SessionEvent.AgentSelected,
  SessionEvent.ModelSelected,
  SessionEvent.Moved,
  SessionEvent.Deleted,
  AcfContextEvent.Retired,
  AcfContextEvent.HandedOver,
  AcfContextEvent.Released,
  AcfContextEvent.Reenrolled,
] as const
const baseline = Schema.is(Schema.Struct({ initial: Schema.Literal(true) }))
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const hour = (value: unknown, depth = 0): boolean => {
  if (depth > 64 || value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((item) => hour(item, depth + 1))
  return Object.entries(value).some(([key, item]) =>
    key === "cache_control"
      ? item !== null && typeof item === "object" && "ttl" in item && item.ttl === "1h"
      : hour(item, depth + 1),
  )
}

/** The owning plugin replaces its non-secret placeholder and passes other credentials through. */
const engaged = (request: HttpClientRequest.HttpClientRequest, after: Headers) => {
  // The plugin engages on either field; a mixed request could retain the other, real credential.
  if (request.headers.authorization !== undefined && request.headers["x-api-key"] !== undefined) return false
  const before = request.headers.authorization ?? request.headers["x-api-key"]
  const bearer = after.get("authorization")
  return before !== undefined && bearer !== null && /^Bearer\s+\S+/i.test(bearer) && bearer !== before
}

export const make = (initial: Policy = defaults, pool = CacheHoldPool.shared) =>
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope
    const registry = registries.get(jobs) ?? { sequence: 0, waits: new Map<SessionSchema.ID, Wait>() }
    registries.set(jobs, registry)
    const owner = {
      policy: initial,
      generation: 0,
      circuit: false,
      closed: false,
      signal: Deferred.makeUnsafe<void>(),
    }
    const sessions = new Map<SessionSchema.ID, Session>()
    const waits = new Map<SessionSchema.ID, Wait>()
    const pending = new Map<Attempt, Pending>()
    const changed = () => {
      const signal = owner.signal
      owner.signal = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(signal, Exit.void)
    }
    const discard = (attempt: Attempt) => {
      const value = pending.get(attempt)
      if (value) pool.release(value.bytes)
      pending.delete(attempt)
    }
    const release = (sessionID: SessionSchema.ID, reason: string) =>
      Effect.gen(function* () {
        const state = sessions.get(sessionID)
        if (!state) return
        const flight = state.flight
        state.flight = undefined
        const capture = state.capture
        if (capture) pool.release(capture.bytes)
        state.capture = undefined
        changed()
        if (flight?.fiber) {
          yield* Effect.forkIn(Fiber.interrupt(flight.fiber), scope, { startImmediately: true })
          yield* Effect.logInfo("prompt-cache-hold", {
            event: "preempted",
            session: sessionID,
            reason,
            holds: flight.wait.holds,
            wait: flight.wait.id,
          })
        }
        if (!capture) return
        yield* Effect.logInfo("prompt-cache-hold", {
          event: "disarmed",
          session: sessionID,
          reason,
          wait: waits.get(sessionID)?.id,
        })
      })
    const refresh = Effect.gen(function* () {
      if (sessions.size === 0) return
      const running = new Set(
        (yield* jobs.live).flatMap((job) =>
          job.status === "running" && job.recovery.kind === "subagent" ? [job.recovery.parentSessionID] : [],
        ),
      )
      for (const sessionID of registry.waits.keys()) {
        if (!running.has(sessionID)) registry.waits.delete(sessionID)
      }
      for (const sessionID of sessions.keys()) {
        if (running.has(sessionID)) {
          const wait = registry.waits.get(sessionID) ?? { id: ++registry.sequence, holds: 0, stopped: false }
          registry.waits.set(sessionID, wait)
          if (waits.get(sessionID) !== wait) {
            if (waits.has(sessionID)) yield* release(sessionID, "wait-ended")
            waits.set(sessionID, wait)
            changed()
          }
          continue
        }
        if (!waits.has(sessionID)) continue
        yield* release(sessionID, "wait-ended")
        waits.delete(sessionID)
        changed()
      }
    })
    const invalidate: Interface["invalidate"] = (sessionID, reason = "invalidate") =>
      Effect.gen(function* () {
        const state = sessions.get(sessionID)
        if (!state) return
        state.epoch++
        for (const attempt of state.attempts) discard(attempt)
        yield* release(sessionID, reason)
        if (reason === "session.deleted") {
          sessions.delete(sessionID)
          waits.delete(sessionID)
        }
        changed()
      })

    const acquire: Interface["acquire"] = (sessionID) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          if ((yield* CacheHoldReplay.Replay) || !owner.policy.enabled || owner.closed) return undefined
          const state = sessions.get(sessionID) ?? { epoch: 0, attempts: new Set<Attempt>(), anchor: 0 }
          sessions.set(sessionID, state)
          yield* release(sessionID, "superseded")
          for (const previous of state.attempts) discard(previous)
          const epoch = state.epoch
          const generation = owner.generation
          const close = Effect.sync(() => {
            state.attempts.delete(attempt)
            discard(attempt)
            changed()
          })
          const attempt: Attempt = {
            close,
            capture: (request, authenticated, middleware, dispatched) =>
              Effect.gen(function* () {
                // Decide provenance before retaining headers, bytes, or a replay handle.
                if (yield* CacheHoldReplay.Replay) return
                if (owner.closed || owner.generation !== generation || !owner.policy.enabled || owner.circuit) return
                if (!state.attempts.has(attempt) || state.current !== attempt || state.epoch !== epoch) return
                if (!engaged(request, authenticated) || request.body._tag !== "Uint8Array") return
                const parsed = decode(new TextDecoder().decode(request.body.body))
                if (Option.isNone(parsed) || !hour(parsed.value)) return
                // Automatic caching would move onto the appended ping and write a new suffix.
                if (parsed.value !== null && typeof parsed.value === "object" && "cache_control" in parsed.value) return
                discard(attempt)
                if (!pool.take(request.body.body.byteLength)) {
                  yield* Effect.logWarning("prompt-cache-hold", {
                    event: "memory-ceiling",
                    session: sessionID,
                    bytes: request.body.body.byteLength,
                  })
                  return
                }
                const body = new Uint8Array(request.body.body)
                pending.set(attempt, {
                  request: HttpClientRequest.bodyUint8Array(request, body, request.headers["content-type"]),
                  middleware,
                  dispatched,
                  epoch,
                  bytes: body.byteLength,
                  generation,
                })
              }),
            accept: (accepted, usage) =>
              Effect.gen(function* () {
                yield* refresh
                const candidate = pending.get(attempt)
                const active = state.attempts.delete(attempt)
                pending.delete(attempt)
                const read = usage?.cacheReadInputTokens
                const write = usage?.cacheWriteInputTokens
                const valid =
                  accepted &&
                  active &&
                  candidate &&
                  state.current === attempt &&
                  state.epoch === epoch &&
                  !owner.closed &&
                  owner.generation === generation &&
                  owner.policy.enabled &&
                  !owner.circuit &&
                  read !== undefined &&
                  write !== undefined &&
                  Number.isFinite(read) &&
                  Number.isFinite(write) &&
                  read >= 0 &&
                  write >= 0 &&
                  read + write > 0
                if (!valid || read === undefined || write === undefined || !candidate) {
                  if (candidate) pool.release(candidate.bytes)
                  changed()
                  return false
                }
                if (waits.get(sessionID)?.stopped) {
                  pool.release(candidate.bytes)
                  return false
                }
                state.capture = { ...candidate, expected: read + write }
                state.anchor = candidate.dispatched
                changed()
                yield* Effect.logInfo("prompt-cache-hold", {
                  event: "armed",
                  session: sessionID,
                  expected: read + write,
                  wait: waits.get(sessionID)?.id,
                })
                return true
              }),
          }
          state.current = attempt
          state.attempts.add(attempt)
          changed()
          return attempt
        }),
        (attempt) => attempt?.close ?? Effect.void,
      )

    const service = Service.of({
      acquire,
      invalidate,
      epoch: (sessionID) => sessions.get(sessionID)?.epoch,
      configure: (policy, reload = false) =>
        Effect.gen(function* () {
          const previous = owner.policy
          const same =
            policy.enabled === previous.enabled &&
            policy.interval === previous.interval &&
            policy.maxHolds === previous.maxHolds &&
            policy.source === previous.source
          if (same) {
            if (!reload) return
            // Other model/prompt settings can change the prefix without changing cache_hold's policy.
            for (const [sessionID, state] of sessions) {
              state.epoch++
              yield* release(sessionID, "settings")
            }
            for (const attempt of pending.keys()) discard(attempt)
            changed()
            return
          }
          owner.generation++
          owner.policy = policy
          owner.circuit = false
          for (const attempt of pending.keys()) discard(attempt)
          for (const sessionID of sessions.keys()) yield* release(sessionID, "settings")
          changed()
          yield* Effect.logInfo("prompt-cache-hold", {
            event: "activation",
            enabled: policy.enabled,
            intervalSec: policy.interval / 1000,
            maxHolds: policy.maxHolds,
            source: policy.source,
          })
        }),
      endTurn: (sessionID) =>
        Effect.gen(function* () {
          yield* refresh
          if (!waits.has(sessionID)) yield* release(sessionID, "no-delegation")
        }),
      get: (sessionID) => sessions.get(sessionID)?.capture,
      wait: (sessionID) => {
        const wait = waits.get(sessionID)
        return wait ? { ...wait } : undefined
      },
      status: () => ({ generation: owner.generation, circuit: owner.circuit, closed: owner.closed }),
      outstanding: (sessionID) => sessions.get(sessionID)?.attempts.size ?? 0,
      stats: () => ({
        captures: [...sessions.values()].filter((state) => state.capture !== undefined).length,
        pending: pending.size,
      }),
    })
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const signal = owner.signal
          if (!owner.policy.enabled) {
            yield* Deferred.await(signal)
            continue
          }
          const version = jobs.liveVersion()
          yield* refresh
          yield* Effect.raceFirst(jobs.liveChanged(version), Deferred.await(signal))
        }
      }),
    )
    yield* bus.subscribe(invalidations).pipe(
      // Initial admission belongs to this request, not an older cached prefix.
      Stream.runForEach((event) =>
        event.type === SessionEvent.InstructionsUpdated.type && baseline(event.metadata?.instructions)
          ? Effect.void
          : invalidate(event.data.sessionID, event.type),
      ),
      Effect.forkScoped,
    )
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const signal = owner.signal
          yield* refresh
          const now = yield* Clock.currentTimeMillis
          const deadlines: number[] = []
          for (const [sessionID, state] of sessions) {
            const capture = state.capture
            if (!capture || state.flight) continue
            if (
              owner.closed ||
              !owner.policy.enabled ||
              owner.circuit ||
              capture.epoch !== state.epoch ||
              capture.generation !== owner.generation
            ) {
              yield* release(sessionID, "ineligible")
              continue
            }
            const expires = state.anchor + 3_600_000
            if (now < state.anchor || now >= expires) {
              yield* release(sessionID, "retention-horizon")
              continue
            }
            const wait = waits.get(sessionID)
            if (wait?.stopped || (wait && wait.holds >= owner.policy.maxHolds)) {
              if (wait) wait.stopped = true
              yield* release(sessionID, "max-holds")
              continue
            }
            const due = state.anchor + owner.policy.interval
            if (!wait || state.attempts.size > 0 || now < due) {
              deadlines.push(wait && state.attempts.size === 0 ? Math.min(due, expires) : expires)
              continue
            }
            wait.holds++
            const flight: Flight = { capture, wait }
            state.flight = flight
            flight.fiber = yield* Effect.forkIn(
              Effect.gen(function* () {
                yield* refresh
                if (
                  state.flight !== flight ||
                  state.capture !== capture ||
                  state.attempts.size > 0 ||
                  waits.get(sessionID) !== wait
                )
                  return
                yield* Effect.logInfo("prompt-cache-hold", {
                  event: "hold",
                  session: sessionID,
                  holds: wait.holds,
                  expected: capture.expected,
                  wait: wait.id,
                })
                const result = yield* CacheHoldReplay.send(capture)
                if (
                  owner.closed ||
                  state.flight !== flight ||
                  state.capture !== capture ||
                  capture.generation !== owner.generation ||
                  capture.epoch !== state.epoch ||
                  waits.get(sessionID) !== wait
                )
                  return
                state.flight = undefined
                if (result.type === "full") {
                  state.anchor = result.dispatched
                  if (result.output > 2_000 || wait.holds >= owner.policy.maxHolds) wait.stopped = true
                }
                if (result.type === "miss") {
                  owner.circuit = true
                  for (const attempt of pending.keys()) discard(attempt)
                }
                yield* Effect.logInfo("prompt-cache-hold", {
                  event: result.type === "full" ? "read" : "miss",
                  session: sessionID,
                  holds: wait.holds,
                  expected: capture.expected,
                  read: result.read,
                  creation: result.creation,
                  output: result.output,
                  wait: wait.id,
                })
                if (result.type === "miss") {
                  yield* Effect.logWarning("prompt-cache-hold", {
                    event: "circuit",
                    session: sessionID,
                    reason: result.reason,
                  })
                  for (const id of sessions.keys()) yield* release(id, "circuit")
                  return
                }
                if (wait.stopped) {
                  yield* release(sessionID, result.output > 2_000 ? "costly-output" : "max-holds")
                }
                changed()
              }),
              scope,
            )
          }
          if (deadlines.length === 0) {
            yield* Deferred.await(signal)
            continue
          }
          yield* Effect.raceFirst(Deferred.await(signal), Effect.sleep(Math.max(0, Math.min(...deadlines) - now)))
        }
      }),
    )
    // Registered last: revoke authority before interrupting the observers/holds during scope closure.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        owner.closed = true
        for (const sessionID of sessions.keys()) yield* release(sessionID, "shutdown")
        for (const attempt of pending.keys()) discard(attempt)
        for (const state of sessions.values()) state.attempts.clear()
        sessions.clear()
        waits.clear()
        changed()
      }),
    )
    return service
  })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const service = yield* make()
    const previous: { entries?: readonly Entry[] } = {}
    const warnings = { invalid: "", warming: false }
    const reload = Effect.gen(function* () {
      const entries = yield* config.entries()
      const changed = previous.entries !== undefined && !isDeepStrictEqual(previous.entries, entries)
      previous.entries = entries
      const settings = CacheHoldSettings.resolve(entries)
      if (settings.invalid && warnings.invalid !== settings.policy.source)
        yield* Effect.logWarning("prompt-cache-hold", { event: "config-invalid", source: settings.policy.source })
      warnings.invalid = settings.invalid ? settings.policy.source : ""
      yield* service.configure(settings.policy, changed)
      if (settings.policy.enabled && settings.warming && !warnings.warming)
        yield* Effect.logWarning("prompt-cache-hold", {
          event: "warming-conflict",
          reason: "both features send traffic on root sessions",
        })
      warnings.warming = settings.policy.enabled && settings.warming
    })
    yield* reload
    yield* bus.subscribe(Event.Updated).pipe(
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    // Entries change after the debounced reload, not on its earlier raw filesystem notification.
    yield* reload
    return service
  }),
)
export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Job.node, Bus.node, LayerNodePlatform.httpClient],
})
