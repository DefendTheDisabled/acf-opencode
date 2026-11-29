export * as AcfOrigin from "./acf-origin.js"

import { Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

// ACF (CP-ocp-103 §2.6): who produced an admitted input, stored as `metadata.acf.origin`. This is the single home of
// the DTO: Core, CP-ocp-104/105 and plugins import it from here. Absent is normal (imported v1 rows and
// every row written before Interlink carry none). After the first landing it evolves only by adding optional fields,
// and readers ignore unknown fields and unknown kind or channel values.

/** Who, by role. */
export const Kind = Schema.Literals(["user", "agent", "system", "unknown"]).annotate({ identifier: "AcfOrigin.Kind" })
export type Kind = typeof Kind.Type

/**
 * By which route: `tui`, `interlink`, `interlink-cli`, `command-line`, `api` or `plugin:<id>`. Consumers dispatch on
 * kind plus channel; `interlink-cli`, `command-line` and `api` are channels, not kinds.
 */
export const Channel = Schema.String.annotate({ identifier: "AcfOrigin.Channel" })
export type Channel = typeof Channel.Type

export const channels = {
  tui: "tui",
  interlink: "interlink",
  cli: "interlink-cli",
  // ACF: input OpenCode's own command line submitted without a person typing it into a composer: `opencode run`, or
  // a terminal's or Mini's start-up message from its argument or piped input. A person or a script may have sent it.
  command: "command-line",
  api: "api",
  /** ACF: CP-ocp-113 (K 6.1): an item from a session on another service, with `attested` and never `sender`. */
  peer: "interlink-peer",
  plugin: (id: string) => `plugin:${id}`,
} as const

/**
 * A sender the harness itself recorded. `sessionID` is the native ID used to open it. `identity` is CP-ocp-102's
 * frozen identity snapshot (`AcfAgentIdentity.Info`, its single home), taken once at send from the issuing assistant
 * row (P-1): its selected model and profile are unknown by construction and are never filled in from a later Session
 * read. Never a display label, never parsed, never repainted.
 */
export const Sender = Schema.Struct({
  sessionID: SessionID,
  identity: AcfAgentIdentity.Info,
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

const AttestedModel = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  variant: Schema.String.pipe(optional),
})

/**
 * ACF: CP-ocp-113 (K 6.1). A remote sender as the receiving service recorded it on the `interlink-peer` channel:
 * `service`, `host` and `context` from the authenticated connection, the session and its identity as the sending
 * service reported them, and `label` written once at admission from the receiver's verified view. It proves which
 * home sent the item, not which agent authored it; readers show it "as reported by", never as a navigable sender.
 */
export const Attested = Schema.Struct({
  service: Schema.String,
  host: Schema.String,
  context: Schema.String,
  sessionID: Schema.String,
  label: Schema.String,
  identity: Schema.Struct({
    projectID: Schema.String,
    projectLabel: Schema.String.pipe(optional),
    agentID: Schema.String.pipe(optional),
    profileAlias: Schema.String.pipe(optional),
    selectedModel: AttestedModel.pipe(optional),
    servedModel: AttestedModel.pipe(optional),
    scope: Schema.Literals(["authorship", "selection"]),
  }),
  /** The sending service's time of sending, as it reported it. */
  sentAt: Schema.String,
}).annotate({ identifier: "AcfOrigin.Attested" })
export interface Attested extends Schema.Schema.Type<typeof Attested> {}

/** The longest cooperative sender claim kept on the `interlink-cli` channel. */
export const CLAIM_LIMIT = 256

/**
 * HTTP headers a client may send to name its route (CP-ocp-104 §2.1): `client` is `tui` from the terminal's own
 * client (and Mini's) for what is typed into it, `command-line` from OpenCode's command line, or `interlink-cli` from
 * the script; `from` is the script's percent-encoded sender claim. Cooperative: they name a route, not a person, and
 * the server records them only where Interlink is on.
 */
export const headers = { client: "x-acf-client", from: "x-acf-from" } as const

export const Info = Schema.Struct({
  kind: Kind,
  channel: Channel,
  /** Native senders only: present only when the harness itself recorded the sender. */
  sender: Sender.pipe(optional),
  /** A cooperative sender claim, shown as claimed; never parsed into `sender`, never navigable. */
  claimedSender: Schema.String.check(Schema.isMaxLength(CLAIM_LIMIT)).pipe(optional),
  /** ACF: CP-ocp-113. A remote sender's account, on the `interlink-peer` channel only; never with `sender`. */
  attested: Attested.pipe(optional),
  /** Admission time, epoch milliseconds. */
  at: Schema.Finite,
  relation: Relation.pipe(optional),
  /** The slash command a user input came through. */
  via: Schema.String.pipe(optional),
  /**
   * CP-ocp-123 4.4: the User Task this user message answers, with its subject, for the request's tag. Stamped only by
   * the answer route; a client's is stripped with the rest of its origin.
   */
  answers: Schema.Struct({ task: SessionMessage.ID, subject: Schema.String }).pipe(optional),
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
