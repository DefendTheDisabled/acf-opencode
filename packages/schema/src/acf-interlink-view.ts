export * as AcfInterlinkView from "./acf-interlink-view.js"

import { Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { Project } from "./project.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

/** A peer may have been deleted between the task read and its session read. Its native address still survives. */
export const Party = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID.pipe(optional),
  identity: AcfAgentIdentity.Info.pipe(optional),
}).annotate({ identifier: "AcfInterlinkView.Party" })
export interface Party extends Schema.Schema.Type<typeof Party> {}

export const Task = Schema.Struct({
  id: SessionMessage.ID,
  state: Schema.Literal("open"),
  admitted: Schema.Literals(["pending", "admitted", "read", "withdrawn", "undeliverable"]),
  holder: SessionID,
  sender: SessionID.pipe(optional),
  other: Party.pipe(optional),
  created: NonNegativeInt,
  age: NonNegativeInt,
}).annotate({ identifier: "AcfInterlinkView.Task" })
export interface Task extends Schema.Schema.Type<typeof Task> {}

/**
 * ACF: CP-ocp-113 (CP 2.16). An open task with a session on another service: its own type in its own list, so
 * native `tasks` and their decoders are unchanged. Its other party is shown by its service's label, never linked or
 * looked up here, and never counted among local sessions. A held task is also in `tasks` (its holder is local).
 */
export const PeerTask = Schema.Struct({
  id: SessionMessage.ID,
  direction: Schema.Literals(["held", "sent"]),
  kind: Schema.Literals(["task", "start"]),
  /** The local session: a held task's holder, a sent task's sender. */
  sessionID: SessionID,
  /** The other service, by its ID and its label from N's formatter. */
  service: Schema.String,
  label: Schema.String,
  /** A sent task's holder there, once known (an owed start has none): another service's session, never a local one. */
  holder: Schema.String.pipe(optional),
  /** That holder's peer reference (`interlink://…`). */
  reference: Schema.String.pipe(optional),
  /** A sent task's delivery and B's decision as this service knows them; outbox states, never native `admitted`. */
  delivery: Schema.Literals(["owed", "uncertain", "accepted", "refused", "expired", "withdrawn", "ended"]).pipe(
    optional,
  ),
  admission: Schema.Literals([
    "unknown",
    "accepted",
    "refused",
    "tombstoned",
    "reserved",
    "closed-before-input",
    "closed-input-unconfirmed",
  ]).pipe(optional),
  created: NonNegativeInt,
  age: NonNegativeInt,
}).annotate({ identifier: "AcfInterlinkView.PeerTask" })
export interface PeerTask extends Schema.Schema.Type<typeof PeerTask> {}

/** Current open work, not transcript/history or a promise that any peer is executing. */
export const Info = Schema.Struct({
  root: SessionID,
  counts: Schema.Record(Schema.String, Schema.Struct({ open: NonNegativeInt })),
  tasks: Schema.Array(Task),
  /** ACF: CP-ocp-113 (CP 2.16): present only when the family root has tasks with other services. */
  peerTasks: Schema.Array(PeerTask).pipe(optional),
}).annotate({ identifier: "AcfInterlinkView" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

/**
 * A contact-map member: an existing top-level session that exchanged an admitted Interlink task, message or return with
 * the family root, in either direction. A projection of its native session row, not a `Session.Info`.
 */
export const Contact = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID,
  title: Schema.String.pipe(optional),
  agent: Agent.ID.pipe(optional),
  // Stored selection only, published for the root's role-profile display. Never served-model or membership proof.
  model: Model.Ref.pipe(optional),
  created: NonNegativeInt,
  updated: NonNegativeInt,
}).annotate({ identifier: "AcfInterlinkView.Contact" })
export interface Contact extends Schema.Schema.Type<typeof Contact> {}

/** Every contact of the root, newest activity first; history from the retained Interlink journal, not a time window. */
export const Contacts = Schema.Struct({
  root: SessionID,
  contacts: Schema.Array(Contact),
}).annotate({ identifier: "AcfInterlinkContacts" })
export interface Contacts extends Schema.Schema.Type<typeof Contacts> {}
