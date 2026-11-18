export * as ProfileIdentity from "./identity.js"

import path from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { ProfileAgent } from "./agent.js"
import type { Tool } from "@opencode/schema/tool"
import { Agent } from "../../agent.js"
import { Database } from "../../database/database.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Model } from "../../model.js"
import { ModelResolver } from "../../model-resolver.js"
import { Plugin } from "../../plugin/service.js"
import { ProjectTable } from "../../project/sql.js"
import { Session } from "@opencode/schema/session"
import { SessionErrors } from "../../session/error.js"
import { SessionRunnerModel } from "../../session/runner/model.js"
import { SessionMessageTable } from "../../session/sql.js"
import { SessionStore } from "../../session/store.js"

export class EvidenceError extends Schema.TaggedError<EvidenceError>()("ProfileIdentity.EvidenceError", {
  sessionID: Session.ID,
  message: Schema.String,
}) {}

export class CatalogError extends Schema.TaggedError<CatalogError>()("ProfileIdentity.CatalogError", {
  agent: Agent.ID,
  message: Schema.String,
}) {}

export type Catalog =
  | { readonly state: "unavailable"; readonly reason: "catalog-unavailable" }
  | {
      readonly state: "ready"
      readonly agent: Agent.Info
      readonly profiles: ReadonlyArray<NonNullable<Agent.Info["modelProfiles"]>[number]>
      /** Declared default, not an availability or permission claim. */
      readonly default?: Model.Ref
      /** Present only for explicit activate:true creation preflight. */
      readonly selection?: Model.Ref
    }

const unavailable = { state: "unavailable", reason: "catalog-unavailable" } as const
const header = Schema.decodeUnknownOption(Schema.Struct({ agent: Agent.ID, model: Model.Ref }))
const copy = (model: Model.Ref): Model.Ref => ({ ...model })
const same = (left: Location.Ref, right: Location.Ref) => {
  const a = LocationServiceMap.canonical(left)
  const b = LocationServiceMap.canonical(right)
  return a.directory === b.directory && a.workspaceID === b.workspaceID
}

const stored = Effect.fn("ProfileIdentity.stored")(function* (sessionID: Session.ID) {
  const sessions = yield* SessionStore.Service
  const session = yield* sessions.get(sessionID)
  if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
  const database = yield* Database.Service
  const project = yield* database.db
    .select({ name: ProjectTable.name, directory: ProjectTable.worktree })
    .from(ProjectTable)
    .where(eq(ProjectTable.id, session.projectID))
    .get()
    .pipe(Effect.orDie)
  const identity: AcfAgentIdentity.Info = {
    sessionID: session.id,
    projectID: session.projectID,
    projectLabel:
      project?.name || (project && path.basename(project.directory)) || path.basename(session.location.directory),
    agentID: session.agent,
    parentID: session.parentID,
    selectedModel: session.model && copy(session.model),
    profile: { state: "unknown", reason: "catalog-unavailable" },
    served: { state: "unknown" },
    scope: "selection",
  }
  return { session, identity }
})

/** Native catalog selection only: no provider construction, serving resolution, credential or package loading. */
export const selected = Effect.fn("ProfileIdentity.selected")(function* (agent: Agent.Info, models: Model.Interface) {
  const available = yield* models.available()
  const preferred =
    agent.model &&
    available.find((model) => model.providerID === agent.model?.providerID && model.id === agent.model.id)
  if (preferred && agent.model) return copy(agent.model)
  const fallback = yield* models.default()
  const model =
    fallback && ModelResolver.hasPackage(fallback)
      ? fallback
      : available.find((item) => ModelResolver.hasPackage(item) && Model.supportsText(item))
  return model ? Model.Ref.make({ providerID: model.providerID, id: model.id }) : undefined
})

/**
 * Non-activating P-2. The caller owns acquisition/settlement of the actual target Location. A wrong/unacquired or
 * unverified generation exposes only stored facts; it never borrows a caller's same-named agent or boots a target.
 */
export const read = Effect.fn("ProfileIdentity.read")(function* (sessionID: Session.ID) {
  const value = yield* stored(sessionID)
  const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  if (!location || !same(location, value.session.location)) return value.identity
  const agents = Option.getOrUndefined(yield* Effect.serviceOption(Agent.Service))
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(Plugin.Service))
  if (!agents || !plugins?.contextInventory?.().complete) return value.identity
  const agent = yield* agents.select(value.session.agent)
  if (!agent.info)
    return yield* new SessionErrors.AgentNotFoundError({
      sessionID,
      agent: agent.id,
      ...(agent.reason === undefined ? {} : { reason: agent.reason }),
    })
  const models = Option.getOrUndefined(yield* Effect.serviceOption(Model.Service))
  const model =
    value.session.model ?? agent.profile?.model ?? (models ? yield* selected(agent.info, models) : undefined)
  return {
    ...value.identity,
    agentID: agent.id,
    agentLabel: agent.info.name,
    selectedModel: model && copy(model),
    profile: AcfAgentIdentity.profile(agent.info.modelProfiles, model),
  } satisfies AcfAgentIdentity.Info
})

/** Header only. Native accepted tool execution is the precondition; streamed alone is not authentication. */
export const issuing = Effect.fn("ProfileIdentity.issuing")(function* (
  context: Pick<Tool.Context, "sessionID" | "messageID" | "agent">,
) {
  const database = yield* Database.Service
  const row = yield* database.db
    .select({
      sessionID: SessionMessageTable.session_id,
      type: SessionMessageTable.type,
      agent: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.agent')`,
      providerID: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.model.providerID')`,
      modelID: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.model.id')`,
      variant: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.model.variant')`,
      streamed: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.time.streamed')`,
    })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, context.messageID))
    .get()
    .pipe(Effect.orDie)
  const evidence =
    row && row.type === "assistant" && row.sessionID === context.sessionID && typeof row.streamed === "number"
      ? Option.getOrUndefined(
          header({
            agent: row.agent,
            model: {
              providerID: row.providerID,
              id: row.modelID,
              ...(row.variant == null ? {} : { variant: row.variant }),
            },
          }),
        )
      : undefined
  if (
    !evidence ||
    !evidence.agent ||
    !evidence.model.providerID ||
    !evidence.model.id ||
    evidence.agent !== context.agent
  )
    return yield* new EvidenceError({
      sessionID: context.sessionID,
      message: "Missing or conflicting accepted issuing-assistant evidence",
    })
  return { agent: evidence.agent, model: copy(evidence.model) }
})

/** Native tool execute entry, before any ask/wait. Streamed is NOT completed: tools are still settling. */
export const forCall = Effect.fn("ProfileIdentity.forCall")(function* (context: Tool.Context) {
  const value = yield* stored(context.sessionID)
  const evidence = yield* issuing(context)
  const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  const agents = Option.getOrUndefined(yield* Effect.serviceOption(Agent.Service))
  const agent =
    location && same(location, value.session.location) && agents ? yield* agents.get(evidence.agent) : undefined
  return {
    ...value.identity,
    agentID: evidence.agent,
    agentLabel: agent?.name,
    selectedModel: undefined,
    profile: { state: "unknown", reason: "selection-unavailable" },
    served: { state: "known", model: copy(evidence.model), assistantMessageID: context.messageID },
    scope: "attempt",
  } satisfies AcfAgentIdentity.Info
})

const inspect = Effect.fn("ProfileIdentity.inspect")(function* (
  agentID: Agent.ID,
  options: { readonly activate?: boolean; readonly profile?: string },
) {
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(Plugin.Service))
  const agents = Option.getOrUndefined(yield* Effect.serviceOption(Agent.Service))
  if (!plugins || !agents) return unavailable
  if (options.activate) yield* plugins.awaitActivation
  if (!plugins.contextInventory?.().complete) return unavailable
  // Keep the native guarded read view: selecting an incompatible generation is an execution defect, not a read.
  const agent = yield* agents.get(agentID)
  if (!agent) {
    const selected = yield* agents
      .select(agentID)
      .pipe(
        Effect.catchDefect((error) =>
          error instanceof ProfileAgent.ConfigurationError ? Effect.succeed(undefined) : Effect.die(error),
        ),
      )
    return yield* new CatalogError({ agent: agentID, message: selected?.reason ?? `Agent not found: "${agentID}"` })
  }
  // View, published map and pointer default are one get snapshot; never borrow a second generation's selection.
  const resolution = Object.hasOwn(agent.agentResolution ?? {}, agentID) ? agent.agentResolution?.[agentID] : undefined
  const profile =
    resolution && "agent" in resolution
      ? agent.modelProfiles?.find((entry) => entry.alias === resolution.profile)
      : undefined
  const profiles = agent.modelProfiles ?? []
  const declared = profile?.model ?? profiles[0]?.model ?? agent.model
  const result: Extract<Catalog, { state: "ready" }> = {
    state: "ready",
    agent,
    profiles,
    default:
      declared && (!profiles.length || AcfAgentIdentity.profile(profiles, declared).state === "known")
        ? copy(declared)
        : undefined,
  }
  if (!options.activate) return result
  const named = options.profile === undefined ? undefined : profiles.find((item) => item.alias === options.profile)
  if (options.profile !== undefined && !named)
    return yield* new CatalogError({
      agent: agentID,
      message: `Unknown model profile ${JSON.stringify(options.profile)} for ${agentID}`,
    })
  const models = Option.getOrUndefined(yield* Effect.serviceOption(Model.Service))
  if (!models) return yield* new CatalogError({ agent: agentID, message: `Model catalog unavailable for ${agentID}` })
  const choice = named?.model ?? profile?.model ?? profiles[0]?.model ?? (yield* selected(agent, models))
  if (!choice) return yield* new CatalogError({ agent: agentID, message: `No model is available for ${agentID}` })
  if (profiles.length && AcfAgentIdentity.profile(profiles, choice).state !== "known")
    return yield* new CatalogError({
      agent: agentID,
      message: `Ambiguous model profile for ${choice.providerID}/${choice.id}`,
    })
  const model = (yield* models.available()).find(
    (item) => item.providerID === choice.providerID && item.id === choice.id,
  )
  if (!model)
    return yield* new SessionRunnerModel.ModelUnavailableError({ providerID: choice.providerID, modelID: choice.id })
  yield* ModelResolver.withVariant(model, choice.variant)
  return { ...result, selection: copy(choice) }
})

/**
 * P-3 takes a Location.Ref BEFORE a Session exists. Native contextEffectOption is its passive cache probe; get is
 * used only for explicit activation, after caller-owned access checks. No fabricated Session.Info or new service.
 */
export const catalog = Effect.fn("ProfileIdentity.catalog")(function* (
  agentID: Agent.ID,
  options: { readonly location?: Location.Ref; readonly activate?: boolean; readonly profile?: string } = {},
) {
  const current = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  const location = options.location ?? current
  if (!location) return unavailable
  if (current && same(current, location)) return yield* inspect(agentID, options)
  const locations = Option.getOrUndefined(yield* Effect.serviceOption(LocationServiceMap.Service))
  if (!locations) return unavailable
  if (options.activate) return yield* inspect(agentID, options).pipe(Effect.provide(locations.get(location)))
  const context = yield* locations.contextEffectOption(location)
  if (Option.isNone(context)) return unavailable
  return yield* inspect(agentID, options).pipe(Effect.provideContext(context.value))
}, Effect.scoped)

export const format = AcfAgentIdentity.format
export const resource = AcfAgentIdentity.resource
