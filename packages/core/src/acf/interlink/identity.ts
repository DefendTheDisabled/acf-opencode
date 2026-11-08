export * as InterlinkIdentity from "./identity.js"

import path from "path"
import { Effect } from "effect"
import type { AcfOrigin } from "@opencode/schema/acf-origin"
import type { Agent as AgentSchema } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Project as ProjectSchema } from "@opencode/schema/project"
import type { Session } from "@opencode/schema/session"
import type { Tool } from "@opencode/schema/tool"
import type { SessionStore } from "../../session/store.js"

// CP-ocp-103 §3 plug points P-1 and P-2, written against CP-ocp-102's shared identity contract v0.7 (field names,
// profile membership rule, display form and resource spelling). This is the build-time interim: slice P replaces
// these functions with CP-102's library (forCall, read, format, the resource formatter) and deletes this file.

export type Identity = AcfOrigin.Identity

/** Why a send cannot freeze its sender: the issuing assistant row is missing or does not belong to the call. */
export class MissingEvidence {
  readonly _tag = "InterlinkIdentity.MissingEvidence"
  constructor(readonly reason: string) {}
}

export const projectLabel = (project: Pick<ProjectSchema.Info, "name" | "canonical"> | undefined) =>
  project === undefined ? undefined : project.name || path.basename(project.canonical)

/**
 * P-1 `forCall`: the sender's authorship, frozen once at tool execute entry from the issuing assistant row. Local
 * tools run only after their response is accepted, so the row then records the accepted attempt. Selected model and
 * profile stay unknown: there is no contemporaneous evidence of them, and `Session.Info.model` is the selection.
 */
export const forCall = Effect.fnUntraced(function* (
  store: SessionStore.Interface,
  context: Pick<Tool.Context, "sessionID" | "agent" | "messageID">,
  session: Session.Info,
  project: Pick<ProjectSchema.Info, "name" | "canonical"> | undefined,
) {
  const issued = yield* store.message(context.messageID)
  if (issued === undefined) return yield* Effect.fail(new MissingEvidence("the issuing response is not recorded"))
  if (issued.sessionID !== context.sessionID)
    return yield* Effect.fail(new MissingEvidence("the issuing response belongs to another session"))
  const message = issued.message
  if (message.type !== "assistant")
    return yield* Effect.fail(new MissingEvidence("the issuing record is not a response"))
  if (message.agent !== context.agent)
    return yield* Effect.fail(new MissingEvidence("the issuing response names another agent"))
  return {
    sessionID: session.id,
    projectID: session.projectID,
    ...(projectLabel(project) === undefined ? {} : { projectLabel: projectLabel(project) }),
    agentID: context.agent,
    ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    profile: { state: "unknown", reason: "selection-unavailable" },
    served: { state: "known", model: message.model, assistantMessageID: message.id },
    scope: "attempt",
  } satisfies Identity
})

/** CP-102 contract §3: current membership of the selected provider/model in the agent's profile list. */
export const membership = (
  agent: Pick<AgentSchema.Info, "modelProfiles"> | undefined,
  selected: Model.Ref | undefined,
): AcfOrigin.Profile => {
  if (agent === undefined) return { state: "unknown", reason: "catalog-unavailable" }
  const profiles = agent.modelProfiles ?? []
  if (profiles.length === 0) return { state: "none" }
  if (selected === undefined) return { state: "unknown", reason: "selection-unavailable" }
  const matches = profiles.filter(
    (profile) => profile.model.providerID === selected.providerID && profile.model.id === selected.id,
  )
  if (matches.length === 1) return { state: "known", alias: matches[0].alias }
  return { state: "unknown", reason: matches.length === 0 ? "unlisted" : "ambiguous" }
}

/**
 * P-2 `read`, for a session whose Location the caller has acquired and whose plugin activation it has awaited: the
 * agent comes from that Location's settled catalog. Never selects, repairs or writes.
 */
export const read = (
  session: Session.Info,
  agent: AgentSchema.Info | undefined,
  project: Pick<ProjectSchema.Info, "name" | "canonical"> | undefined,
): Identity => {
  const selected = session.model ?? agent?.model
  return {
    sessionID: session.id,
    projectID: session.projectID,
    ...(projectLabel(project) === undefined ? {} : { projectLabel: projectLabel(project) }),
    ...(session.agent === undefined && agent === undefined ? {} : { agentID: session.agent ?? agent!.id }),
    ...(agent === undefined ? {} : { agentLabel: agent.name }),
    ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
    ...(selected === undefined ? {} : { selectedModel: selected }),
    profile: membership(agent, selected),
    served: { state: "unknown" },
    scope: "selection",
  }
}

/** The persisted-facts view, for a session whose Location is not loaded: the catalog is unavailable, never `none`. */
export const stored = (
  session: Session.Info,
  project: Pick<ProjectSchema.Info, "name" | "canonical"> | undefined,
): Identity => ({
  sessionID: session.id,
  projectID: session.projectID,
  ...(projectLabel(project) === undefined ? {} : { projectLabel: projectLabel(project) }),
  ...(session.agent === undefined ? {} : { agentID: session.agent }),
  ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
  ...(session.model === undefined ? {} : { selectedModel: session.model }),
  profile: { state: "unknown", reason: "catalog-unavailable" },
  served: { state: "unknown" },
  scope: "selection",
})

/**
 * CP-102 contract §5: `agent:model@project:session`. The model component is the configured model ID verbatim: the
 * served model for authorship, the selected model for a current-selection view. An unknown model is omitted.
 */
export const format = (identity: Identity) => {
  const model =
    identity.scope === "attempt"
      ? identity.served.state === "known"
        ? identity.served.model.id
        : undefined
      : identity.selectedModel?.id
  const agent = identity.agentID ?? identity.agentLabel ?? "unknown agent"
  const project = identity.projectLabel ?? identity.projectID ?? "unknown project"
  return `${agent}${model === undefined ? "" : `:${model}`}@${project}:${identity.sessionID}`
}

const segment = (value: string) =>
  Array.from(new TextEncoder().encode(value), (byte) => {
    const char = String.fromCharCode(byte)
    return /[A-Za-z0-9._~-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }).join("")

/**
 * CP-102 contract §6: the `interlink` resources for contacting a session. The bare agent is always required; a
 * profiled target adds `<agent>#<alias>`. Each literal segment is percent-encoded, so ordinary names stay byte-identical.
 */
export const resources = (agentID: string, profile: AcfOrigin.Profile) =>
  profile.state === "known" ? [segment(agentID), `${segment(agentID)}#${segment(profile.alias)}`] : [segment(agentID)]

export const resource = (agentID: string) => segment(agentID)
