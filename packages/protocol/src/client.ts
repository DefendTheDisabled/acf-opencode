import { LocationNotFoundError, InvalidRequestError, SessionNotFoundError } from "./errors.js"
import { makeDefaultApi } from "./api.js"
import type { Api } from "./api.js"
import type { Context } from "effect"
import { HttpApiMiddleware } from "effect/http-api"
import type { EventGroup } from "./groups/event.js"

class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware>()(
  "@opencode/client/LocationMiddleware",
  { error: [LocationNotFoundError] },
) {}

class SessionLocationMiddleware extends HttpApiMiddleware.Service<SessionLocationMiddleware>()(
  "@opencode/client/SessionLocationMiddleware",
  { error: [InvalidRequestError, SessionNotFoundError, LocationNotFoundError] },
) {}

type ClientApiShape = Api<
  Context.Service.Identifier<typeof LocationMiddleware>,
  Context.Service.Shape<typeof LocationMiddleware>,
  Context.Service.Identifier<typeof SessionLocationMiddleware>,
  Context.Service.Shape<typeof SessionLocationMiddleware>,
  Context.Service.Identifier<typeof SessionLocationMiddleware>,
  Context.Service.Shape<typeof SessionLocationMiddleware>,
  typeof EventGroup
>

export const ClientApi: ClientApiShape = makeDefaultApi({
  locationMiddleware: LocationMiddleware,
  // The real server uses a form-specific middleware with an undocumented `global` sentinel branch.
  // The generated client only needs a middleware identity for API typing.
  formLocationMiddleware: SessionLocationMiddleware,
  sessionLocationMiddleware: SessionLocationMiddleware,
})

export const groupNames = {
  "server.server": "server",
  "server.debug": "debug",
  "server.migration": "migration",
  "server.location": "location",
  "server.agent": "agent",
  "server.plugin": "plugin",
  "server.session": "session",
  "server.message": "message",
  "server.model": "model",
  "server.generate": "generate",
  "server.voice": "voice",
  "server.provider": "provider",
  "server.integration": "integration",
  "server.websearch": "websearch",
  "server.usage": "usage",
  "server.flag": "flag",
  "server.credential": "credential",
  "server.form": "form",
  "server.permission": "permission",
  "server.fs": "file",
  "server.command": "command",
  "server.skill": "skill",
  "server.rpc": "rpc",
  "server.event": "event",
  "server.pty": "pty",
  "server.experimental": "experimental",
  "server.shell": "shell",
  "server.mcp": "mcp",
  "server.reference": "reference",
  "server.project": "project",
  "server.worktree": "worktree",
  "server.vcs": "vcs",
  "server.config": "config",
  "server.interlink": "interlink",
} as const

// Legacy aliases preserve previously shipped paths. Interlink's reads are new, so they never had a stable path to keep.
const unshipped = new Set([
  "interlink.view",
  "interlink.contacts",
  // ACF CP-ocp-121: the User Task list is new as well; CP-ocp-123: so is the answer.
  "interlink.userTasks",
  "interlink.userTaskAnswer",
  // ACF CP-ocp-125: and the User Activity log.
  "interlink.userActivity",
  // ACF CP-ocp-122: the session-only interrupt is new too.
  "session.interruptOwn",
])
export const clientAlias = (alias: { readonly from: ReadonlyArray<string> }) => !unshipped.has(alias.from.join("."))

// Experimental routes carry no compatibility promise, so the generated clients nest them under
// `client.experimental` instead of beside stable methods. The URL decides rather than the OpenAPI
// id, because the URL is what callers depend on and an id can miss its `experimental.` prefix.
export const clientNamespace = (endpoint: { readonly path: string }) =>
  endpoint.path === "/api/experimental" || endpoint.path.startsWith("/api/experimental/") ? "experimental" : undefined

// The client paths that shipped before experimental methods moved under `client.experimental`. Each keeps a
// deprecated alias until the next minor. Frozen: endpoints added since never had another path.
export const deprecatedClientPaths = new Set([
  "config.update",
  "file.unwatch",
  "file.watch",
  "file.write",
  "generate.decisions",
  "generate.image",
  "generate.text",
  "integration.wellknown.add",
  "mcp.add",
  "mcp.client.token",
  "mcp.connect",
  "mcp.disconnect",
  "mcp.remove",
  "migration.v1.status",
  "session.export",
  "session.import",
  "session.instructions.entry.list",
  "session.instructions.entry.put",
  "session.instructions.entry.remove",
  "session.log",
  "session.skill",
  "session.stats",
  "session.wait",
  "usage.limits",
  "voice.models",
  "voice.session",
  // ACF: these experimental methods shipped in acf.1's clients with an alias at the stable path too; keep the alias.
  "permission.temporary",
  "permission.temporary.list",
  "permission.temporary.remove",
  "session.contextStatus",
  "usage.subscription",
])

export const promiseOmitEndpoints = new Set([
  "pty.connect",
  "persistentPty.connect",
  "mcp.client",
  "machine.link",
  "generate.textLegacy",
])
export const effectOmitEndpoints = new Set([
  "fs.read",
  "fs.write",
  "media.get",
  "blob.get",
  "artifacts.view",
  "skill.file",
  "pty.connect",
  "persistentPty.connect",
  "mcp.client",
  "machine.link",
  "generate.textLegacy",
])
