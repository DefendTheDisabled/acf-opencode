import { ServerEvent } from "@opencode/schema/server-event"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { UnauthorizedError } from "../errors.js"

export const ServerInfo = Schema.Struct({
  version: Schema.String,
  // 0 means the runtime has no OS process identity (e.g. workerd).
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  // The machine's name, absent where the runtime has none (e.g. workerd).
  hostname: Schema.optional(Schema.String),
  urls: Schema.Array(Schema.String),
  paths: Schema.Struct({
    tmp: Schema.String,
  }),
  // Optional at every level so clients still decode servers that predate a capability.
  capabilities: Schema.optional(
    Schema.Struct({
      persistentPty: Schema.optional(Schema.Boolean),
    }),
  ),
  // ACF: CP-int-017. Experimental fields on this stable endpoint; optional at every level, as above.
  experimental: Schema.optional(
    Schema.Struct({
      eventStreamClients: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description:
            "Experimental: may change without compatibility guarantees. Advisory and instantaneous: the number of /api/event subscriptions this server holds when it answers, filtered by type or not, from any client (windows, web and SDK clients, collectors and viewers); in-process plugins are not counted. A stream stays counted until its subscription ends: a disconnected client stays counted until the server observes the close or a failed write, and a stream that overflowed stays counted until its output has drained. The server's heartbeat every 15 seconds surfaces many dead connections, but it is not a liveness deadline. Read it again right before acting on it.",
        }),
      ),
      eventStreamIDs: Schema.optional(
        Schema.Array(ServerEvent.SubscriptionID).annotate({
          description:
            "Experimental: may change without compatibility guarantees. The subscription IDs of those same streams, from the same snapshot; each stream's first server.connected frame carries its own. A client whose latest own ID is the only one listed knows that no other counted stream was held at that instant. No endpoint accepts these IDs.",
        }),
      ),
      // ACF: CP-int-015. The service's own folders, so a client of this server, such as a window's plugin, can find
      // settings kept beside them without assuming a layout. Paths only, behind the same authentication as `paths.tmp`.
      paths: Schema.optional(
        Schema.Struct({
          config: Schema.String,
          state: Schema.String,
          configDirs: Schema.Array(Schema.String),
        }).annotate({
          description:
            "Experimental: may change without compatibility guarantees. Absolute folders this service resolved when it started. `config` and `state` are its `opencode` folders under XDG_CONFIG_HOME and XDG_STATE_HOME, or their defaults, where tools that follow those variables, plugins included, keep their settings and state. `configDirs` are the global folders Core looks in for its own configuration, in the order Core applies them, lowest priority first: OPENCODE_CONFIG_DIR when set, else `config`; then the system folder, whose managed settings override it. Each is listed whether or not it exists. Folder paths only, never file contents.",
        }),
      ),
    }),
  ),
}).annotate({ identifier: "ServerInfo" })
export type ServerInfo = typeof ServerInfo.Type

export const PairingCode = Schema.Struct({
  code: Schema.String,
  expires_in: Schema.Int,
}).annotate({ identifier: "PairingCode" })
export type PairingCode = typeof PairingCode.Type

export const PairingSession = Schema.Struct({
  token: Schema.String,
}).annotate({ identifier: "PairingSession" })
export type PairingSession = typeof PairingSession.Type

export const PAIRING_CONNECT_PATH = "/auth/connect/:code"

const PAIRING_CONNECT_URL = /^\/auth\/connect\/[^/]+$/

export function isPairingConnectURL(url: URL) {
  return PAIRING_CONNECT_URL.test(url.pathname)
}

export const ServerGroup = HttpApiGroup.make("server.server")
  .add(
    HttpApiEndpoint.get("server.info", "/api/info", {
      success: ServerInfo,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "server.info",
        summary: "Get server info",
        description: "Return the server identity, connection URLs, paths, and readiness status.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("server.pair", "/api/pair", {
      success: PairingCode,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "server.pair",
        summary: "Create pairing code",
        description: "Create a short-lived, single-use code for a /auth/connect/:code pairing link.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("server.connect", PAIRING_CONNECT_PATH, {
      params: { code: Schema.String },
      success: PairingSession,
      error: UnauthorizedError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "server.connect",
        summary: "Redeem pairing code",
        description:
          "Redeem a pairing code. Browsers receive a session cookie and a redirect to the web app; requests that accept JSON receive a session token to use as the password.",
      }),
    ),
  )
  .annotateMerge(OpenApi.annotations({ title: "server" }))
