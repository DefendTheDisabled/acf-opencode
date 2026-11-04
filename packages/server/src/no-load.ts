// Author: Assistant-Sonnet 2026-11-03T00:56-06:00
// CP-ocp-098: opt-in no-load observations. Header presence selects the mode; only version "1" is supported.
import { Effect } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"

const NO_LOAD_HEADER = "x-opencode-no-load"

export const noLoadMarker = (request: HttpServerRequest.HttpServerRequest): string | undefined =>
  request.headers[NO_LOAD_HEADER]

export const unloaded = () => HttpServerResponse.jsonUnsafe({ state: "unloaded" }, { status: 503 })

export const unsupported = () => HttpServerResponse.jsonUnsafe({ state: "unsupported" }, { status: 400 })

// Acknowledges that this request honored no-load, not that it succeeded; marked seams register it before any refusal.
export const echoSupport = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, NO_LOAD_HEADER, "1")),
)
