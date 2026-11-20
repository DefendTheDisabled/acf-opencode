export * as CacheHoldReplay from "./replay.js"

import { LLMRequest } from "@opencode/ai"
import type { Usage } from "@opencode/ai/effect"
import { Auth, RequestExecutor, type HttpMiddleware } from "@opencode/ai/route"
import { Context, Effect, Layer, Option, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http"
import type { Model } from "../../model.js"
import type { ModelResolver } from "../../model-resolver.js"
import { CacheHoldCaches } from "./caches.js"
import type { Capture, Check } from "./service.js"

export const Replay = Context.Reference<boolean>("@opencode/CacheHold/Replay", { defaultValue: () => false })
export const text =
  "This message is a ping meant to keepalive session cache — request you supply an immediate trivial response."
/** The Anthropic Messages ping, as CP-ocp-082 sent it. */
export const ping = { role: "user", content: [{ type: "text", text }] } as const

export type Outcome =
  | {
      readonly type: "full"
      readonly dispatched: number
      readonly read: number
      readonly creation: 0
      readonly output: number
    }
  | {
      readonly type: "miss"
      readonly reason: string
      readonly read?: number
      readonly creation?: number
      readonly output?: number
    }
  /** Not sent: no circuit, no re-anchor. */
  | { readonly type: "declined"; readonly reason: string }

export const classify = (
  usage: Usage | undefined,
  finished: boolean,
  expected: number,
  dispatched: number,
): Outcome => {
  const read = usage?.cacheReadInputTokens
  const creation = usage?.cacheWriteInputTokens
  const output = usage?.outputTokens
  if (
    !finished ||
    read === undefined ||
    creation === undefined ||
    output === undefined ||
    ![read, creation, output].every((value) => Number.isFinite(value) && value >= 0)
  )
    return { type: "miss", reason: "usage", read, creation, output }
  if (creation === 0 && read === expected) return { type: "full", dispatched, read, creation, output }
  return { type: "miss", reason: creation > 0 ? (read > 0 ? "partial" : "cold") : "mismatch", read, creation, output }
}

/** A check that failed before a hold was sent. */
export class Declined extends Error {
  readonly _tag = "CacheHoldDeclined"
  constructor(readonly reason: string) {
    super(`cache hold declined: ${reason}`)
  }
}

/**
 * A synchronous currency check over state read just before: a decline reason, `"stale"` when what it read has
 * changed since, or no reason while the hold is still wanted; with the clock's time.
 */
export type Verdict = () => { readonly reason?: string; readonly now: number }

export interface Dependencies {
  readonly models: Pick<Model.Interface, "available">
  readonly resolver: Pick<ModelResolver.Interface, "resolveModel">
  /** Reads what every currency check needs and returns the synchronous check over it. */
  readonly currency: Effect.Effect<Verdict>
}

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const full = (request: HttpClientRequest.HttpClientRequest) =>
  Option.getOrUndefined(HttpClientRequest.toUrl(request))?.toString()
const print = (request: HttpClientRequest.HttpClientRequest) => {
  const url = full(request)
  return url === undefined ? undefined : CacheHoldCaches.fingerprint(url)
}
const finishes = new Set(["stop", "length", "tool-calls"])
// The phase a failure before dispatch happened in names its decline.
type Phase = "unresolved" | "prepare" | "hook"
// Liveness that keeps changing while a hold is checked declines it rather than racing it.
const rounds = 3

/** Runs a currency check, reading again while what it read has gone stale. */
const settle = <A>(currency: Effect.Effect<Verdict>, decide: (verdict: ReturnType<Verdict>) => A) =>
  Effect.gen(function* () {
    for (const _ of Array.from({ length: rounds })) {
      const verdict = yield* currency
      // Deciding and acting on the verdict happen in one synchronous step.
      const result = yield* Effect.sync(() => {
        const current = verdict()
        return current.reason === "stale" ? undefined : { value: decide(current) }
      })
      if (result) return result.value
    }
    return decide({ reason: "wait", now: 0 })
  })

/** A hook's replacement must be inspectable and must not add remote work. */
const inspectable = (request: HttpClientRequest.HttpClientRequest, row: CacheHoldCaches.Row) => {
  if (request.headers["content-encoding"] !== undefined || request.body._tag !== "Uint8Array") return false
  const parsed = decode(new TextDecoder().decode(request.body.body))
  return Option.isSome(parsed) && !row.declined(parsed.value)
}

/**
 * Re-sends a capture with the ping appended: the same available model resolved afresh, prepared by its own route for
 * the same destination, through the conversation's plugin hooks, behind a fence immediately before the HTTP call.
 */
export const send = (capture: Capture, context: Dependencies) => {
  const progress: {
    phase: Phase
    dispatched?: number
    declined?: string
    /** The fingerprint of the one request the fence admitted, and whether the client has sent it. */
    admitted?: string
    sent?: boolean
  } = { phase: "unresolved" }
  const declined = (reason: string): Outcome => ({ type: "declined", reason })
  return Effect.gen(function* () {
    const early = yield* settle(context.currency, (verdict) => verdict.reason)
    if (early !== undefined) return declined(early)
    const stamp = capture.stamp
    const info = (yield* context.models.available()).find(
      (model) => model.providerID === stamp.ref.providerID && model.id === stamp.ref.id,
    )
    if (!info) return declined("unavailable")
    if (stamp.package === undefined || info.package !== stamp.package) return declined("binding")
    const resolved = yield* context.resolver
      .resolveModel(info, stamp.ref.variant, { noInstall: true })
      .pipe(Effect.option)
    if (Option.isNone(resolved)) return declined("unresolved")
    const model = resolved.value.model
    const route = model.route
    if (
      resolved.value.package === undefined ||
      resolved.value.package !== stamp.package ||
      model.id !== stamp.model ||
      route.id !== stamp.route ||
      route.protocol !== stamp.protocol ||
      route.transport.id !== stamp.transport ||
      (stamp.baseURL === undefined
        ? route.endpoint.baseURL !== undefined
        : route.endpoint.baseURL === undefined || CacheHoldCaches.fingerprint(route.endpoint.baseURL) !== stamp.baseURL)
    )
      return declined("binding")
    if (capture.hadAuth && route.auth === Auth.none) return declined("credential-removed")
    const row = CacheHoldCaches.rows[capture.protocol]
    // The row's model rules apply to the model resolved now, which a catalog change can alter under the same stamp.
    if (row?.model && !row.model(model)) return declined("binding")
    const parsed = decode(new TextDecoder().decode(capture.body))
    const body = row && Option.isSome(parsed) ? row.ping(parsed.value, text) : undefined
    if (!row || !body) return declined("prepare")
    progress.phase = "prepare"
    const request = new LLMRequest({ ...capture.settings, model, system: [], messages: [] })
    const destination = capture.post ?? capture.url
    const fence: Check = (sent, replaced) =>
      settle(context.currency, (verdict) => {
        const target = print(sent)
        const failed =
          verdict.reason ??
          (sent.method !== "POST" || target !== destination || (replaced && !inspectable(sent, row))
            ? "hook"
            : undefined)
        if (failed !== undefined) {
          progress.declined = failed
          return failed
        }
        progress.dispatched = verdict.now
        progress.admitted = target
        return undefined
      }).pipe(Effect.flatMap((failed) => (failed === undefined ? Effect.void : Effect.fail(new Declined(failed)))))
    const http: HttpMiddleware = capture.chain
      ? capture.chain(fence)
      : (sent, handler) => fence(sent, false).pipe(Effect.andThen(handler(sent)))
    const prepared = yield* route.prepareTransport(body, request, { http }).pipe(Effect.option)
    if (Option.isNone(prepared)) return declined("prepare")
    const preparedRequest = CacheHoldCaches.record(prepared.value) ? prepared.value.request : undefined
    if (!HttpClientRequest.isHttpClientRequest(preparedRequest) || print(preparedRequest) !== capture.url)
      return declined("destination")
    progress.phase = "hook"
    const scope = yield* Scope.Scope
    const client = yield* HttpClient.HttpClient
    const init = Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit))
    // withScope explicitly aborts/closes the HTTP resource on every hold exit, including before body parsing.
    const scoped = HttpClient.transformResponse(HttpClient.withScope(client), (effect) =>
      effect.pipe(Effect.provideService(Scope.Scope, scope)),
    )
    // The hold's own client sends only the one request its fence admitted, to the admitted destination, and never
    // follows a redirect: a transport that skips the middleware, or a server that redirects, cannot carry the hold
    // somewhere the fence did not check.
    const gated = HttpClient.transform(scoped, (effect, outgoing) =>
      Effect.gen(function* () {
        const allowed = yield* Effect.sync(() => {
          if (progress.dispatched === undefined || progress.sent || print(outgoing) !== progress.admitted) {
            if (progress.dispatched === undefined) progress.declined = "fence"
            return false
          }
          progress.sent = true
          return true
        })
        if (!allowed)
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request: outgoing,
                description: "cache hold: request not admitted by its fence",
              }),
            }),
          )
        return yield* effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { ...init, redirect: "error" }))
      }),
    )
    const executor = yield* RequestExecutor.Service.pipe(
      Effect.provide(
        Layer.fresh(RequestExecutor.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, gated)))),
      ),
    )
    const seen: { error: boolean; finish?: string; usage?: Usage } = { error: false }
    // Drain to the protocol's end: Bedrock reports usage after its stop event.
    yield* route.streamPrepared(prepared.value, request, { http: executor }).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "provider-error") seen.error = true
          if (event.type !== "step-finish" && event.type !== "finish") return
          seen.finish = event.reason.normalized
          if (event.usage !== undefined) seen.usage = event.usage
        }),
      ),
    )
    const dispatched = progress.dispatched
    if (dispatched === undefined) return declined("fence")
    if (seen.error) return { type: "miss", reason: "provider-error" } satisfies Outcome
    // A refusal or guardrail finish is a miss whatever its counters say.
    if (seen.finish === undefined || !finishes.has(seen.finish))
      return { type: "miss", reason: "finish" } satisfies Outcome
    return classify(seen.usage, true, capture.expected, dispatched)
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption("120 seconds"),
    Effect.map((result): Outcome => {
      if (Option.isSome(result)) return result.value
      return progress.dispatched === undefined ? declined(progress.phase) : { type: "miss", reason: "timeout" }
    }),
    Effect.catchCause(() =>
      Effect.succeed<Outcome>(
        progress.declined !== undefined
          ? declined(progress.declined)
          : progress.dispatched === undefined
            ? declined(progress.phase)
            : { type: "miss", reason: "failure" },
      ),
    ),
    Effect.provideService(Replay, true),
  )
}
