export * as InterlinkIngress from "./interlink-origin"

import type { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkOrigin } from "@opencode/core/acf/interlink/origin"
import type { Session } from "@opencode/core/session"
import { Clock, Effect } from "effect"
import { HttpServerRequest } from "effect/http"

// ACF CP-ocp-104 2.1 and CP-ocp-123 4.4: the origin stamp on input arriving over HTTP, shared by the session and
// Interlink handlers so both strip a client's `acf.origin` and classify the request the same way.

type Metadata = Record<string, unknown> | undefined

/** The request's route by the cooperative header rule. It certifies a channel, never a person. */
export const classified = Effect.fnUntraced(function* (ingress: InterlinkOrigin.Ingress, via?: string) {
  const request = yield* HttpServerRequest.HttpServerRequest
  return InterlinkOrigin.classify({
    ingress,
    client: request.headers[InterlinkOrigin.CLIENT],
    from: request.headers[InterlinkOrigin.FROM],
    at: yield* Clock.currentTimeMillis,
    via,
  })
})

/** CP-ocp-104 2.1: the origin of input arriving here, only where Interlink is on for the session it reaches. */
export const origin = Effect.fnUntraced(function* (
  interlink: AcfInterlink.Interface,
  sessionID: Session.ID,
  ingress: InterlinkOrigin.Ingress,
  via?: string,
) {
  if (!(yield* InterlinkOrigin.stamping(interlink, sessionID))) return undefined
  return yield* classified(ingress, via)
})

/** A client-supplied `acf.origin` is discarded whether or not Interlink is on; every other key is kept. */
export const ingress = Effect.fnUntraced(function* (
  interlink: AcfInterlink.Interface,
  sessionID: Session.ID,
  kind: InterlinkOrigin.Ingress,
  metadata: Metadata,
) {
  const kept = InterlinkOrigin.strip(metadata)
  const found = yield* origin(interlink, sessionID, kind)
  return found === undefined ? kept : InterlinkOrigin.stamp(kept, found)
})

/**
 * CP-ocp-123 4.4: an answer is stamped whatever its Location's switches and marker say, since a task kept from before a
 * switch-off can still be answered, and only the stamped link answers it. Core completes the stamp with the task.
 */
export const answer = Effect.fnUntraced(function* (metadata: Metadata) {
  return InterlinkOrigin.stamp(InterlinkOrigin.strip(metadata), yield* classified("prompt"))
})
