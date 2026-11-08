export * as AcfOrigin from "./acf-origin.js"

import { Schema } from "effect"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { Project } from "./project.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

// ACF (CP-ocp-103 §2.6): who produced an admitted input, stored as `metadata.acf.origin`. This is the single home of
// the DTO: Core re-exports it, CP-ocp-104/105 and plugins import it from here. Absent is normal (imported v1 rows and
// every row written before Interlink carry none). After the first landing it evolves only by adding optional fields,
// and readers ignore unknown fields and unknown kind or channel values.

/** Who, by role. */
export const Kind = Schema.Literals(["user", "agent", "system", "unknown"]).annotate({ identifier: "AcfOrigin.Kind" })
export type Kind = typeof Kind.Type

/**
 * By which route: `tui`, `interlink`, `interlink-cli`, `api` or `plugin:<id>`. Consumers dispatch on kind plus
 * channel; `interlink-cli` and `api` are channels, not kinds.
 */
export const Channel = Schema.String.annotate({ identifier: "AcfOrigin.Channel" })
export type Channel = typeof Channel.Type

export const channels = {
  tui: "tui",
  interlink: "interlink",
  cli: "interlink-cli",
  api: "api",
  plugin: (id: string) => `plugin:${id}`,
} as const

/** CP-ocp-102 contract §3: current membership of the selected provider/model in the agent's profile list. */
export const Profile = Schema.Union([
  Schema.Struct({ state: Schema.tag("none") }),
  Schema.Struct({ state: Schema.tag("known"), alias: Schema.String }),
  Schema.Struct({ state: Schema.tag("unknown"), reason: Schema.String }),
]).annotate({ identifier: "AcfOrigin.Profile" })
export type Profile = typeof Profile.Type

/** The model Core resolved for the identified attempt, or unknown without contemporaneous evidence. */
export const Served = Schema.Union([
  Schema.Struct({
    state: Schema.tag("known"),
    model: Model.Ref,
    assistantMessageID: SessionMessage.ID.pipe(optional),
  }),
  Schema.Struct({ state: Schema.tag("unknown") }),
]).annotate({ identifier: "AcfOrigin.Served" })
export type Served = typeof Served.Type

/**
 * The frozen identity snapshot (CP-ocp-102 contract §2). A sender's snapshot is taken once at send, from the issuing
 * assistant row; its selected model and profile are unknown by construction and are never filled in from a later
 * Session read. Never a display label, never parsed, never repainted.
 */
export const Identity = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID.pipe(optional),
  projectLabel: Schema.String.pipe(optional),
  agentID: Agent.ID.pipe(optional),
  agentLabel: Schema.String.pipe(optional),
  parentID: SessionID.pipe(optional),
  selectedModel: Model.Ref.pipe(optional),
  profile: Profile,
  served: Served,
  scope: Schema.Literals(["selection", "attempt"]),
}).annotate({ identifier: "AcfOrigin.Identity" })
export interface Identity extends Schema.Schema.Type<typeof Identity> {}

/** A sender the harness itself recorded. `sessionID` is the native ID used to open it. */
export const Sender = Schema.Struct({
  sessionID: SessionID,
  identity: Identity,
}).annotate({ identifier: "AcfOrigin.Sender" })
export interface Sender extends Schema.Schema.Type<typeof Sender> {}

export const RelationKind = Schema.Literals(["task", "return", "message", "cancel", "notice"]).annotate({
  identifier: "AcfOrigin.RelationKind",
})
export type RelationKind = typeof RelationKind.Type

export const Relation = Schema.Struct({
  kind: RelationKind,
  task: SessionMessage.ID.pipe(optional),
}).annotate({ identifier: "AcfOrigin.Relation" })
export interface Relation extends Schema.Schema.Type<typeof Relation> {}

/** The longest cooperative sender claim kept on the `interlink-cli` channel. */
export const CLAIM_LIMIT = 256

export const Info = Schema.Struct({
  kind: Kind,
  channel: Channel,
  /** Native senders only: present only when the harness itself recorded the sender. */
  sender: Sender.pipe(optional),
  /** A cooperative sender claim, shown as claimed; never parsed into `sender`, never navigable. */
  claimedSender: Schema.String.check(Schema.isMaxLength(CLAIM_LIMIT)).pipe(optional),
  /** Admission time, epoch milliseconds. */
  at: Schema.Finite,
  relation: Relation.pipe(optional),
  /** The slash command a user input came through. */
  via: Schema.String.pipe(optional),
}).annotate({ identifier: "AcfOrigin.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

/** Metadata keys: `metadata.acf.origin` and `metadata.acf.interlink`. `acf` is ACF Core's reserved namespace. */
export const NAMESPACE = "acf"
export const ORIGIN = "origin"
export const INTERLINK = "interlink"

const decode = Schema.decodeUnknownOption(Info, { onExcessProperty: "ignore" })

/** The origin an input carries, or undefined when absent or not readable by this version. */
export const read = (metadata: Readonly<Record<string, unknown>> | undefined): Info | undefined => {
  const acf = metadata?.[NAMESPACE]
  if (typeof acf !== "object" || acf === null || Array.isArray(acf)) return undefined
  const value = (acf as Record<string, unknown>)[ORIGIN]
  if (value === undefined) return undefined
  const result = decode(value)
  return result._tag === "Some" ? result.value : undefined
}
