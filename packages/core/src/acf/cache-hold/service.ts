export * as CacheHold from "./service.js"
export { defaults, type Policy } from "./settings.js"

import type { LLMRequest } from "@opencode/ai"
import type { Usage } from "@opencode/ai/effect"
import { Auth, ProviderShared, type HttpMiddleware, type StreamOptions } from "@opencode/ai/route"
import { Agent as AgentSchema } from "@opencode/schema/agent"
import { Event, type Entry } from "@opencode/schema/config"
import type { Model as ModelSchema } from "@opencode/schema/model"
import { isDeepStrictEqual } from "node:util"
import { SessionEvent } from "@opencode/schema/session-event"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import type { HttpClientRequest } from "effect/http"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { ModelResolver } from "../../model-resolver.js"
import { SessionSchema } from "../../session/schema.js"
import { CacheHoldCaches } from "./caches.js"
import { CacheHoldPool } from "./pool.js"
import { CacheHoldReplay } from "./replay.js"
import { CacheHoldSettings, defaults, type Policy } from "./settings.js"

/** What a compiled-request observer receives (`StreamOptions.observe`). */
export type Compiled = Parameters<NonNullable<StreamOptions["observe"]>>[0]

/** The served model a capture belongs to, taken from the resolution that served the request. */
export interface Stamp {
  readonly ref: ModelSchema.Ref
  readonly package: string | undefined
  readonly model: string
  readonly route: string
  readonly protocol: string
  readonly transport: string
  /** The route's base URL; in a pending or installed capture, only its fingerprint. */
  readonly baseURL: string | undefined
}

/** Run on a hold's request after authentication and every plugin hook, immediately before it is sent. */
export type Check = (request: HttpClientRequest.HttpClientRequest, replaced: boolean) => Effect.Effect<void, Error>

/** A provider plugin's HTTP hooks for one conversation: the same routing scope as the request a hold keeps warm. */
export type Chain = (check: Check) => HttpMiddleware

export type Post = CacheHoldCaches.Post

export interface Observation {
  readonly compiled: Compiled
  readonly stamp: Stamp
  /** The canonical agent the runner selected. */
  readonly agent: string
  /** Present when a provider plugin's HTTP hooks wrap this route. */
  readonly hooks?: { readonly chain: Chain; readonly post: Post }
}

/**
 * Request settings a hold re-sends: the compiled request without its model and conversation. Never its `fetch`: a
 * hold is sent only through its own fenced client (an observed request with one is not a candidate).
 */
export type Settings = Omit<LLMRequest, "model" | "system" | "messages" | "includeRaw" | "fetch">

export interface Capture {
  readonly provider: string
  readonly protocol: string
  /** The provider-format body before any configured overlay, encoded with the transport's encoder. */
  readonly body: Uint8Array
  readonly settings: Settings
  readonly stamp: Stamp
  /** The fingerprint of the URL the original request was prepared for. */
  readonly url: string
  /** On a plugin route, the fingerprint of the URL its hooks sent the original request to. */
  readonly post?: string
  readonly chain?: Chain
  readonly agent: string
  /** The shortest marker lifetime, in milliseconds. */
  readonly lifetime: number
  /** The interval in force for this provider, in milliseconds. */
  readonly interval: number
  /** Whether the original route had an authentication definition. */
  readonly hadAuth: boolean
  /** When the original request compiled: the schedule's anchor. */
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
  /** Synchronous: called as the request compiles. Each call replaces this attempt's earlier observation. */
  readonly observe: (input: Observation) => void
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
  readonly status: () => {
    readonly generation: number
    /** True when any provider's circuit is open. */
    readonly circuit: boolean
    /** Providers whose circuit is open. */
    readonly providers: readonly string[]
    readonly closed: boolean
  }
  readonly outstanding: (sessionID: SessionSchema.ID) => number
  readonly stats: () => { readonly captures: number; readonly pending: number }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CacheHold") {}

type Pending = Omit<Capture, "expected" | "body" | "bytes" | "post"> & {
  readonly value: Record<string, unknown>
  readonly hooks?: Post
}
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
] as const
const baseline = Schema.is(Schema.Struct({ initial: Schema.Literal(true) }))
const lower = (keys: readonly string[], names: ReadonlySet<string>) => keys.some((key) => names.has(key.toLowerCase()))

export const make = (initial: Policy = defaults, pool = CacheHoldPool.shared) =>
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const bus = yield* Bus.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const resolver = yield* ModelResolver.Service
    const scope = yield* Scope.Scope
    const registry = registries.get(jobs) ?? { sequence: 0, waits: new Map<SessionSchema.ID, Wait>() }
    registries.set(jobs, registry)
    const owner = {
      policy: initial,
      generation: 0,
      circuits: new Set<string>(),
      closed: false,
      signal: Deferred.makeUnsafe<void>(),
      // Per-agent settings for the observer and the wake-up predicate; selection is still checked through Agent.
      agents: new Map<string, boolean | undefined>(),
      // Whether any agent opts in.
      opted: false,
    }
    const sessions = new Map<SessionSchema.ID, Session>()
    const waits = new Map<SessionSchema.ID, Wait>()
    const pending = new Map<Attempt, Pending>()
    const active = () => !owner.closed && owner.policy.valid && (owner.policy.enabled || owner.opted)
    const changed = () => {
      const signal = owner.signal
      owner.signal = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(signal, Exit.void)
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
            provider: flight.capture.provider,
            reason,
            holds: flight.wait.holds,
            wait: flight.wait.id,
          })
        }
        if (!capture) return
        const wait = waits.get(sessionID)?.id
        yield* Effect.logInfo("prompt-cache-hold", {
          event: "disarmed",
          session: sessionID,
          provider: capture.provider,
          reason,
          // Left out, not written as undefined, when the session is not waiting.
          ...(wait === undefined ? {} : { wait }),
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
    // The runner's own selection: a refused generation, superseded, removed or disabled agent does not hold.
    const holding = (id: string) =>
      agents.select(AgentSchema.ID.make(id)).pipe(
        Effect.map(
          (selected) =>
            selected.id === id &&
            selected.info !== undefined &&
            !("reason" in selected && selected.reason !== undefined) &&
            CacheHoldSettings.holds(owner.policy, selected.info.cacheHold),
        ),
        Effect.catchDefect(() => Effect.succeed(false)),
      )
    const snapshot = Effect.gen(function* () {
      const list = yield* agents.list().pipe(Effect.catchDefect(() => Effect.succeed([])))
      owner.agents = new Map(list.map((agent) => [agent.id, agent.cacheHold]))
      owner.opted = list.some((agent) => agent.cacheHold === true)
      // With nothing left that may hold, stop what is installed or in flight now rather than at its next check.
      if (!active()) for (const sessionID of sessions.keys()) yield* release(sessionID, "inactive")
      changed()
    })
    const invalidate: Interface["invalidate"] = (sessionID, reason = "invalidate") =>
      Effect.gen(function* () {
        const state = sessions.get(sessionID)
        if (!state) return
        state.epoch++
        for (const attempt of state.attempts) pending.delete(attempt)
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
          if (yield* CacheHoldReplay.Replay) return undefined
          if (!active()) {
            // A real request still pre-empts a hold installed or in flight, even when no new capture may arm.
            const existing = sessions.get(sessionID)
            if (!existing) return undefined
            yield* release(sessionID, "superseded")
            for (const previous of existing.attempts) pending.delete(previous)
            return undefined
          }
          const state = sessions.get(sessionID) ?? { epoch: 0, attempts: new Set<Attempt>(), anchor: 0 }
          sessions.set(sessionID, state)
          yield* release(sessionID, "superseded")
          for (const previous of state.attempts) pending.delete(previous)
          const epoch = state.epoch
          const generation = owner.generation
          const close = Effect.sync(() => {
            state.attempts.delete(attempt)
            pending.delete(attempt)
            changed()
          })
          // Cheap checks, in order; an ineligible request allocates nothing.
          const eligible = (input: Observation): Pending | undefined => {
            const compiled = input.compiled
            const route = compiled.route
            if (owner.closed || owner.generation !== generation || !active()) return
            if (!state.attempts.has(attempt) || state.current !== attempt || state.epoch !== epoch) return
            if (!owner.agents.has(input.agent) || !CacheHoldSettings.holds(owner.policy, owner.agents.get(input.agent)))
              return
            if (route.transport.id !== "http-json" || compiled.url === undefined) return
            const provider = input.stamp.ref.providerID
            const row = CacheHoldCaches.rows[route.protocol]
            const interval = CacheHoldSettings.provider(owner.policy, provider, route.protocol)
            if (!row || interval === undefined || owner.circuits.has(provider)) return
            if (input.stamp.package === undefined || (row.model && !row.model(compiled.request.model))) return
            // v2.4.3 (#60970): headers and timeouts moved from `http` to the request's top level; `http` keeps the
            // query, body overlay, encoding and client certificate. A request's own `fetch` would carry the hold past
            // its fenced client. A client certificate (#61832, from a provider's `tls` setting) is presented only by
            // Core's model executor; the hold's fenced client is the plain HTTP client, so a held request would go
            // out without it, and the certificate is key material a capture should not keep. No bundled route, and
            // no plugin hook (`model.request` sets only headers and base URL), sets either field.
            const http = compiled.request.http
            if (compiled.request.fetch !== undefined || http?.tls !== undefined) return
            if (lower(Object.keys(compiled.request.headers ?? {}), CacheHoldCaches.credentialHeaders)) return
            if (lower(Object.keys(http?.query ?? {}), CacheHoldCaches.credentialQuery)) return
            if (!CacheHoldCaches.safeURL(compiled.url)) return
            const overlay = http?.body
            if (
              overlay &&
              Object.keys(overlay).some((key) => overlay[key] !== undefined && CacheHoldCaches.protectedKeys.has(key))
            )
              return
            if (!CacheHoldCaches.record(compiled.body)) return
            const wire = CacheHoldCaches.wire(compiled.body, overlay)
            if (Object.keys(wire).some((key) => !row.allowed.has(key)) || row.declined(wire)) return
            const lifetimes = row.lifetimes(wire)
            if (!lifetimes || lifetimes.length === 0 || lifetimes.some((lifetime) => lifetime <= interval)) return
            const request = compiled.request
            return {
              provider,
              protocol: route.protocol,
              value: compiled.body,
              settings: {
                id: request.id,
                tools: request.tools,
                toolChoice: request.toolChoice,
                // The portable generation knobs are top-level fields of the request now (was `generation`).
                maxTokens: request.maxTokens,
                temperature: request.temperature,
                topP: request.topP,
                topK: request.topK,
                frequencyPenalty: request.frequencyPenalty,
                presencePenalty: request.presencePenalty,
                seed: request.seed,
                stop: request.stop,
                providerOptions: request.providerOptions,
                headers: request.headers,
                timeout: request.timeout,
                http: request.http,
                cache: request.cache,
                promptCacheKey: request.promptCacheKey,
              },
              // Destinations are kept only as fingerprints (§3.3).
              stamp: {
                ...input.stamp,
                baseURL:
                  input.stamp.baseURL === undefined ? undefined : CacheHoldCaches.fingerprint(input.stamp.baseURL),
              },
              url: CacheHoldCaches.fingerprint(compiled.url),
              ...(input.hooks ? { chain: input.hooks.chain, hooks: input.hooks.post } : {}),
              agent: input.agent,
              lifetime: Math.min(...lifetimes),
              interval,
              hadAuth: route.auth !== Auth.none,
              dispatched: compiled.now,
              epoch,
              generation,
            }
          }
          const attempt: Attempt = {
            close,
            observe: (input) => {
              // A later ineligible observation (a retry or fallback) leaves nothing stale.
              pending.delete(attempt)
              const candidate = eligible(input)
              if (candidate) pending.set(attempt, candidate)
            },
            accept: (accepted, usage) =>
              Effect.gen(function* () {
                yield* refresh
                const candidate = pending.get(attempt)
                const current = state.attempts.delete(attempt)
                pending.delete(attempt)
                const read = usage?.cacheReadInputTokens
                const write = usage?.cacheWriteInputTokens
                const measured =
                  read !== undefined &&
                  write !== undefined &&
                  Number.isFinite(read) &&
                  Number.isFinite(write) &&
                  read >= 0 &&
                  write >= 0 &&
                  read + write > 0
                if (!accepted || !current || !candidate || !measured || read === undefined || write === undefined) {
                  changed()
                  return false
                }
                // A selection refusal makes the capture not holdable; it never fails the accepted step.
                const selected = yield* holding(candidate.agent)
                const valid =
                  selected &&
                  state.current === attempt &&
                  state.epoch === epoch &&
                  !owner.closed &&
                  owner.generation === generation &&
                  active() &&
                  !owner.circuits.has(candidate.provider) &&
                  (!candidate.chain ||
                    (candidate.hooks !== undefined && !candidate.hooks.failed && candidate.hooks.url !== undefined))
                if (!valid || waits.get(sessionID)?.stopped) {
                  changed()
                  return false
                }
                // Nothing is encoded for a full pool, and the bytes are allocated only once the pool has room.
                const ceiling = (bytes: number) =>
                  Effect.logWarning("prompt-cache-hold", { event: "memory-ceiling", session: sessionID, bytes })
                if (pool.free() <= 0) {
                  yield* ceiling(0)
                  return false
                }
                const text = yield* Effect.sync(() => ProviderShared.encodeJson(candidate.value)).pipe(
                  Effect.catchDefect(() => Effect.succeed(undefined)),
                )
                if (text === undefined) return false
                const size = Buffer.byteLength(text, "utf8")
                if (!pool.take(size)) {
                  yield* ceiling(size)
                  return false
                }
                const body = new TextEncoder().encode(text)
                state.capture = {
                  provider: candidate.provider,
                  protocol: candidate.protocol,
                  body,
                  settings: candidate.settings,
                  stamp: candidate.stamp,
                  url: candidate.url,
                  ...(candidate.hooks?.url === undefined ? {} : { post: candidate.hooks.url }),
                  ...(candidate.chain === undefined ? {} : { chain: candidate.chain }),
                  agent: candidate.agent,
                  lifetime: candidate.lifetime,
                  interval: candidate.interval,
                  hadAuth: candidate.hadAuth,
                  dispatched: candidate.dispatched,
                  expected: read + write,
                  epoch: candidate.epoch,
                  bytes: body.byteLength,
                  generation: candidate.generation,
                }
                state.anchor = candidate.dispatched
                changed()
                const wait = waits.get(sessionID)?.id
                yield* Effect.logInfo("prompt-cache-hold", {
                  event: "armed",
                  session: sessionID,
                  provider: candidate.provider,
                  expected: read + write,
                  ...(wait === undefined ? {} : { wait }),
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

    // Every check a hold repeats before it is sent. Agent selection is read first, through Agent; everything else is
    // read by the verdict itself, synchronously, at the moment the caller acts on it: the fence after the hooks, and
    // the hold's client when it admits the send. The agents' own revision, which moves with a change and not with
    // its later notification, makes a selection read before a change stale.
    const currency = (
      sessionID: SessionSchema.ID,
      state: Session,
      flight: Flight,
    ): Effect.Effect<CacheHoldReplay.Verdict> =>
      Effect.gen(function* () {
        const capture = flight.capture
        const revision = agents.revision()
        const selected = yield* holding(capture.agent)
        const clock = yield* Clock.Clock
        return () => {
          const now = clock.currentTimeMillisUnsafe()
          const reason = (() => {
            if (agents.revision() !== revision) return "stale"
            if (owner.closed || state.flight !== flight || state.capture !== capture || state.attempts.size > 0)
              return "fence"
            if (capture.epoch !== state.epoch || capture.generation !== owner.generation) return "fence"
            if (owner.circuits.has(capture.provider)) return "fence"
            // The wait is current only while its subagent's job is running in the committed job state now.
            const running = jobs
              .liveNow()
              .some(
                (job) =>
                  job.status === "running" &&
                  job.recovery.kind === "subagent" &&
                  job.recovery.parentSessionID === sessionID,
              )
            if (!running || waits.get(sessionID) !== flight.wait || registry.waits.get(sessionID) !== flight.wait)
              return "wait"
            if (!selected) return "agent"
            if (now < state.anchor || now >= state.anchor + capture.lifetime) return "horizon"
            return undefined
          })()
          return reason === undefined ? { now } : { reason, now }
        }
      })

    const service = Service.of({
      acquire,
      invalidate,
      epoch: (sessionID) => sessions.get(sessionID)?.epoch,
      configure: (policy, reload = false) =>
        Effect.gen(function* () {
          if (isDeepStrictEqual(policy, owner.policy)) {
            if (!reload) return
            // Other model/prompt settings can change the prefix without changing cache_hold's policy.
            for (const [sessionID, state] of sessions) {
              state.epoch++
              yield* release(sessionID, "settings")
            }
            pending.clear()
            changed()
            return
          }
          owner.generation++
          owner.policy = policy
          owner.circuits.clear()
          pending.clear()
          for (const sessionID of sessions.keys()) yield* release(sessionID, "settings")
          changed()
          yield* Effect.logInfo("prompt-cache-hold", {
            event: "activation",
            enabled: policy.enabled,
            valid: policy.valid,
            intervalSec: policy.interval / 1000,
            maxHolds: policy.maxHolds,
            providers: Object.keys(policy.providers).join(","),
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
      status: () => ({
        generation: owner.generation,
        circuit: owner.circuits.size > 0,
        providers: [...owner.circuits],
        closed: owner.closed,
      }),
      outstanding: (sessionID) => sessions.get(sessionID)?.attempts.size ?? 0,
      stats: () => ({
        captures: [...sessions.values()].filter((state) => state.capture !== undefined).length,
        pending: pending.size,
      }),
    })
    // The agent snapshot is read before and after subscribing, so no update is lost between them.
    yield* snapshot
    yield* bus.subscribe(AgentSchema.Event.Updated).pipe(
      Stream.runForEach(() => snapshot),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* snapshot
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const signal = owner.signal
          if (!active()) {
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
              !active() ||
              owner.circuits.has(capture.provider) ||
              capture.epoch !== state.epoch ||
              capture.generation !== owner.generation
            ) {
              yield* release(sessionID, "ineligible")
              continue
            }
            const expires = state.anchor + capture.lifetime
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
            const due = state.anchor + capture.interval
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
                  provider: capture.provider,
                  holds: wait.holds,
                  expected: capture.expected,
                  wait: wait.id,
                })
                const result = yield* CacheHoldReplay.send(capture, {
                  models,
                  resolver,
                  currency: currency(sessionID, state, flight),
                })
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
                if (result.type === "declined") {
                  // Nothing was sent: no circuit, no re-anchor; the reserved slot is spent.
                  yield* Effect.logInfo("prompt-cache-hold", {
                    event: "declined",
                    session: sessionID,
                    provider: capture.provider,
                    reason: result.reason,
                    holds: wait.holds,
                    wait: wait.id,
                  })
                  yield* release(sessionID, "declined")
                  return
                }
                if (result.type === "full") {
                  state.anchor = result.dispatched
                  if (result.output > 2_000 || wait.holds >= owner.policy.maxHolds) wait.stopped = true
                }
                // Policy, not proof of where the fault lies: a partial read (some of the prefix read, the rest written)
                // is treated as this conversation's problem, so it releases only this session and opens no circuit. One
                // observed cause: the ping closes the request's open tool-use turn, and the provider handles a thinking
                // block in that turn differently once a context change has invalidated it, so holding again could not
                // reach what the resumed request will send. A provider-wide change that leaves shared prefixes warm
                // would also look partial; repeated partial misses across sessions are a reason to investigate. Cold
                // reads, errors and refusals still open the circuit.
                const partial = result.type === "miss" && result.reason === "partial"
                if (result.type === "miss" && !partial) {
                  owner.circuits.add(capture.provider)
                  for (const [attempt, value] of pending)
                    if (value.provider === capture.provider) pending.delete(attempt)
                }
                // A counter the provider did not report is left out of the line, never written as undefined.
                yield* Effect.logInfo("prompt-cache-hold", {
                  event: result.type === "full" ? "read" : "miss",
                  session: sessionID,
                  provider: capture.provider,
                  holds: wait.holds,
                  expected: capture.expected,
                  ...(result.read === undefined ? {} : { read: result.read }),
                  ...(result.creation === undefined ? {} : { creation: result.creation }),
                  ...(result.output === undefined ? {} : { output: result.output }),
                  ...(result.type === "miss" ? { kind: result.reason } : {}),
                  wait: wait.id,
                })
                if (partial) {
                  // The hold was sent and counts: at the cap or after a costly reply this wait takes no more captures.
                  if ((result.output ?? 0) > 2_000 || wait.holds >= owner.policy.maxHolds) wait.stopped = true
                  yield* release(sessionID, "partial-miss")
                  return
                }
                if (result.type === "miss") {
                  // The provider's circuit is open: holds on it stop until the cache-hold policy changes.
                  yield* Effect.logWarning("prompt-cache-hold", {
                    event: "circuit",
                    session: sessionID,
                    provider: capture.provider,
                    reason: result.reason,
                  })
                  for (const [id, other] of sessions)
                    if (other.capture?.provider === capture.provider) yield* release(id, "circuit")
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
        pending.clear()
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
    const agents = yield* Agent.Service
    const service = yield* make()
    const previous: { entries?: readonly Entry[] } = {}
    const warnings = { invalid: "", providers: "", warming: false }
    const reload = Effect.gen(function* () {
      const entries = yield* config.entries()
      const changed = previous.entries !== undefined && !isDeepStrictEqual(previous.entries, entries)
      previous.entries = entries
      const settings = CacheHoldSettings.resolve(entries)
      if (settings.invalid && warnings.invalid !== settings.policy.source)
        yield* Effect.logWarning("prompt-cache-hold", { event: "config-invalid", source: settings.policy.source })
      warnings.invalid = settings.invalid ? settings.policy.source : ""
      const providers = settings.warnings.join(",")
      if (providers !== "" && warnings.providers !== providers)
        yield* Effect.logWarning("prompt-cache-hold", {
          event: "config-invalid",
          source: settings.policy.source,
          path: providers,
        })
      warnings.providers = providers
      yield* service.configure(settings.policy, changed)
      const holding =
        settings.policy.valid &&
        (settings.policy.enabled ||
          (yield* agents.list().pipe(Effect.catchDefect(() => Effect.succeed([])))).some(
            (agent) => agent.cacheHold === true,
          ))
      if (holding && settings.warming && !warnings.warming)
        yield* Effect.logWarning("prompt-cache-hold", {
          event: "warming-conflict",
          reason: "both features send traffic on root sessions",
        })
      warnings.warming = holding && settings.warming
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
  deps: [Config.node, Job.node, Bus.node, Agent.node, Model.node, ModelResolver.node, LayerNodePlatform.httpClient],
})
