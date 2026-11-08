export * as InterlinkIdentity from "./identity.js"

import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { Agent } from "@opencode/schema/agent"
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

/** The `interlink` resources for contacting a session: the bare agent always, `<agent>#<alias>` when known. */
export const resources = (agentID: string, profile: AcfAgentIdentity.Profile) =>
  profile.state === "known"
    ? [resource(agentID), ProfileIdentity.resource(Agent.ID.make(agentID), profile.alias)]
    : [resource(agentID)]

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
