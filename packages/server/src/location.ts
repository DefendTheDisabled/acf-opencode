import { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { LocationNotFoundError, InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiMiddleware } from "effect/http-api"
import { missingSession } from "./handlers/session-error"
import { echoSupport, noLoadMarker, unloaded, unsupported } from "./no-load"

export type LocationServices = Layer.Success<ReturnType<(typeof LocationServiceMap.Service)["get"]>>

export class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware, { provides: LocationServices }>()(
  "@opencode/HttpApiLocation",
  { error: [LocationNotFoundError] },
) {}

export function locationErrors<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.catchIf(
      (error): error is Extract<E, FileSystem.DirectoryNotFoundError> =>
        error instanceof FileSystem.DirectoryNotFoundError,
      (error) =>
        Effect.fail(
          new LocationNotFoundError({
            location: { directory: error.directory },
            message: `Location not found: ${error.directory}`,
          }),
        ),
    ),
  )
}

// ACF: plugin readiness waits (changes index V2-72 F-2, V2-89; kept at the v2.4.3 merge for parity). Upstream
// #62796/#63814 removed server-handler waits in favour of client waits; ACF keeps a bounded wait in the handlers
// that read or act on plugin-provided entries, so a cold Location's first answer is complete or an explicit 503,
// never an early empty list or not-found. A settled Location adds no wait.
export const awaitPlugins = Plugin.awaitActivation.pipe(
  Effect.timeoutOrElse({
    duration: "5 seconds",
    orElse: () =>
      Effect.fail(
        new ServiceUnavailableError({
          message: "Location plugins did not finish activating",
          service: "plugin",
        }),
      ),
  }),
)

export function response<A, E, R>(data: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    return {
      location: new Location.Info({
        directory: location.directory,
        project: location.project,
      }),
      data: yield* data,
    }
  })
}

const decodeSessionID = Schema.decodeUnknownEffect(Session.ID)

export const sessionInfo = Effect.fnUntraced(function* (sessions: Session.Interface, sessionID: unknown) {
  const id = yield* decodeSessionID(sessionID).pipe(
    Effect.mapError(() => new InvalidRequestError({ message: "Invalid session ID", field: "sessionID" })),
  )
  return yield* sessions.get(id).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
})

export function requestRef(request: HttpServerRequest.HttpServerRequest): Location.Ref {
  const query = new URL(request.url, "http://localhost").searchParams
  const directory =
    query.get("location[directory]") ||
    (request.headers["x-opencode-directory"] ? decode(request.headers["x-opencode-directory"]) : process.cwd())
  return Location.Ref.make({
    directory: AbsolutePath.make(directory),
  })
}

function decode(input: string) {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export const layer = Layer.effect(
  LocationMiddleware,
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return LocationMiddleware.of((effect, options) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const marker = noLoadMarker(request)
        if (marker === undefined)
          return yield* effect.pipe(Effect.provide(locations.get(requestRef(request))), locationErrors)
        yield* echoSupport
        // CP-ocp-098: header-bearing requests only borrow a Location that exists; a miss never reaches the loader.
        const explicit =
          new URL(request.url, "http://localhost").searchParams.get("location[directory]") ||
          request.headers["x-opencode-directory"]
        if (marker !== "1" || !explicit || options.endpoint.identifier !== "agent.list") return unsupported()
        return yield* locations.contextEffectOption(requestRef(request)).pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.flatMap((context) =>
            Option.isNone(context) ? Effect.succeed(unloaded()) : effect.pipe(Effect.provideContext(context.value)),
          ),
          Effect.scoped,
        )
      }),
    )
  }),
)
