export * as CacheHold from "./service.js"

import type { Usage } from "@opencode/ai"
import type { HttpMiddleware } from "@opencode/ai/route/executor-service"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option, Schema, type Scope } from "effect"
import { HttpClientRequest } from "effect/http"
import type { SessionSchema } from "../../session/schema.js"

export interface Capture {
  readonly request: HttpClientRequest.HttpClientRequest
  readonly middleware: HttpMiddleware
  readonly dispatched: number
  readonly expected: number
  readonly epoch: number
  readonly bytes: number
}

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
  readonly invalidate: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly get: (sessionID: SessionSchema.ID) => Capture | undefined
  readonly outstanding: (sessionID: SessionSchema.ID) => number
  readonly stats: () => { readonly captures: number; readonly pending: number }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CacheHold") {}

type Pending = Omit<Capture, "expected">
type Session = { epoch: number; current?: Attempt; capture?: Capture; attempts: Set<Attempt> }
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

// Step 1 is inert in the native graph. The policy owner will supply the resolved setting in step 2/5.
export const make = (enabled = false) =>
  Effect.gen(function* () {
    const sessions = new Map<SessionSchema.ID, Session>()
    const pending = new Map<Attempt, Pending>()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sessions.clear()
        pending.clear()
      }),
    )

    const acquire: Interface["acquire"] = (sessionID) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (!enabled) return undefined
          const state = sessions.get(sessionID) ?? { epoch: 0, attempts: new Set<Attempt>() }
          sessions.set(sessionID, state)
          state.capture = undefined
          for (const previous of state.attempts) pending.delete(previous)
          const epoch = state.epoch
          const close = Effect.sync(() => {
            state.attempts.delete(attempt)
            pending.delete(attempt)
          })
          const attempt: Attempt = {
            close,
            capture: (request, authenticated, middleware, dispatched) =>
              Effect.sync(() => {
                // Decide provenance before retaining headers, bytes, or a replay handle.
                if (!state.attempts.has(attempt) || state.current !== attempt || state.epoch !== epoch) return
                if (!engaged(request, authenticated) || request.body._tag !== "Uint8Array") return
                const parsed = decode(new TextDecoder().decode(request.body.body))
                if (Option.isNone(parsed) || !hour(parsed.value)) return
                const body = new Uint8Array(request.body.body)
                pending.set(attempt, {
                  request: HttpClientRequest.bodyUint8Array(request, body, request.headers["content-type"]),
                  middleware,
                  dispatched,
                  epoch,
                  bytes: body.byteLength,
                })
              }),
            accept: (accepted, usage) =>
              Effect.sync(() => {
                const candidate = pending.get(attempt)
                const active = state.attempts.delete(attempt)
                pending.delete(attempt)
                if (!accepted || !active || !candidate || state.current !== attempt || state.epoch !== epoch)
                  return false
                const read = usage?.cacheReadInputTokens
                const write = usage?.cacheWriteInputTokens
                // Provider-level optional counters: absent telemetry is not a measured zero.
                if (read === undefined || write === undefined || !Number.isFinite(read) || !Number.isFinite(write))
                  return false
                if (read < 0 || write < 0 || read + write <= 0) return false
                state.capture = { ...candidate, expected: read + write }
                return true
              }),
          }
          state.current = attempt
          state.attempts.add(attempt)
          return attempt
        }),
        (attempt) => attempt?.close ?? Effect.void,
      )

    return Service.of({
      acquire,
      invalidate: (sessionID) =>
        Effect.sync(() => {
          const state = sessions.get(sessionID)
          if (!state) return
          state.epoch++
          state.capture = undefined
          for (const attempt of state.attempts) pending.delete(attempt)
        }),
      get: (sessionID) => sessions.get(sessionID)?.capture,
      outstanding: (sessionID) => sessions.get(sessionID)?.attempts.size ?? 0,
      stats: () => ({
        captures: [...sessions.values()].filter((state) => state.capture !== undefined).length,
        pending: pending.size,
      }),
    })
  })

export const layer = Layer.effect(Service, make())
export const node = makeLocationNode({ service: Service, layer, deps: [] })
