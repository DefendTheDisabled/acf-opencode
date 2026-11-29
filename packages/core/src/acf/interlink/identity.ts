export * as InterlinkIdentity from "./identity.js"

import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { ProfileIdentity } from "../profiles/identity.js"

// CP-ocp-103 §3 plug points, consumed from CP-ocp-102's library (`ProfileIdentity`: forCall, read, catalog, format,
// resource). What stays here is what that library leaves to its consumer: the display fallback for an unknown agent,
// the list of `interlink` resources a contact asserts, and the stored-facts view when a read cannot run.

/**
 * CP-102 contract §5 in the snapshot's own scope: the served model for authorship, the selected model for a current
 * view. The agent part is always the agent ID, never its configured display name (feature lead, C-6): IDs are what
 * the Interlink CLI and ISC already show, they are stable and searchable, and a name may contain `:` or `@`. The
 * library returns nothing when the agent is unknown; Interlink then names the native session.
 */
export const label = (identity: AcfAgentIdentity.Info) =>
  ProfileIdentity.format({ ...identity, agentLabel: undefined }, identity.scope) ??
  `unknown agent@${identity.projectLabel ?? identity.projectID}:${identity.sessionID}`

/** CP-102 contract §6: the bare agent resource. */
export const resource = (agentID: string) => ProfileIdentity.resource(Agent.ID.make(agentID))

/**
 * The `interlink` resources for contacting a session: the bare agent always, `<agent>#<alias>` when its profile is
 * known, and `<agent>#<model ID>` (`modelResource`) for a selected model none of its listed profiles names.
 */
export const resources = (agentID: string, profile: AcfAgentIdentity.Profile, model?: Model.Ref) =>
  profile.state === "known"
    ? [resource(agentID), ProfileIdentity.resource(Agent.ID.make(agentID), profile.alias)]
    : model !== undefined && unlisted(profile)
      ? [resource(agentID), modelResource(agentID, model)]
      : [resource(agentID)]

/**
 * CP-ocp-103 P-2, re-judged once CP-ocp-102 gave Principals profiles: a model the user selected that none of the
 * agent's listed profiles names (`unlisted`) is named by its model ID, as a listed profile is named by its alias, so
 * the agent's `#` rules apply to it rather than refusing every contact. The ID alone, with neither provider nor effort,
 * as the compact label `agent:model` shows it. Accepted residual: an unlisted model whose ID equals one of the agent's
 * listed aliases shares that alias's resource. A model that two listed profiles name (`ambiguous`) is not named this
 * way: either alias's rule may still apply to it, and a model-ID resource would drop it, so it stays closed.
 */
export const modelResource = (agentID: string, model: Model.Ref) =>
  ProfileIdentity.resource(Agent.ID.make(agentID), model.id)

const unlisted = (profile: AcfAgentIdentity.Profile) => profile.state === "unknown" && profile.reason === "unlisted"

/** The selected model a contact names by its ID: one none of its agent's listed profiles names. */
export const unlistedModel = (identity: Pick<AcfAgentIdentity.Info, "profile" | "selectedModel">) =>
  unlisted(identity.profile) ? identity.selectedModel : undefined

/**
 * The resources a contact with this identity asserts, or undefined when its profile cannot be judged and contact
 * fails closed: a catalog or selection not yet known, a model two profiles name, or an unlisted model that is itself
 * unknown. A send, its recheck after an ask, and `session_status` all judge by this.
 */
export const contact = (agentID: string, identity: Pick<AcfAgentIdentity.Info, "profile" | "selectedModel">) => {
  const model = unlistedModel(identity)
  if (identity.profile.state === "unknown" && model === undefined) return undefined
  return resources(agentID, identity.profile, model)
}

/** Persisted facts only, for a session the library could not read (deleted meanwhile, or its agent is gone). */
export const stored = (session: Session.Info): AcfAgentIdentity.Info => ({
  sessionID: session.id,
  projectID: session.projectID,
  ...(session.agent === undefined ? {} : { agentID: session.agent }),
  ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
  ...(session.model === undefined ? {} : { selectedModel: session.model }),
  profile: { state: "unknown", reason: "catalog-unavailable" },
  served: { state: "unknown" },
  scope: "selection",
})
