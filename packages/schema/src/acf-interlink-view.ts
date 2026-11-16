export * as AcfInterlinkView from "./acf-interlink-view.js"

import { Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
import { Agent } from "./agent.js"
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

/** Current open work, not transcript/history or a promise that any peer is executing. */
export const Info = Schema.Struct({
  root: SessionID,
  counts: Schema.Record(Schema.String, Schema.Struct({ open: NonNegativeInt })),
  tasks: Schema.Array(Task),
}).annotate({ identifier: "AcfInterlinkView" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

/**
 * A contact-map member: an existing top-level session that exchanged an admitted Interlink task, message or return with
 * the family root, in either direction. A projection of its native session row, not a `Session.Info`.
 */
export const Contact = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID,
  updated: NonNegativeInt,
}).annotate({ identifier: "AcfInterlinkView.Contact" })
export interface Contact extends Schema.Schema.Type<typeof Contact> {}

/** Every contact of the root, newest activity first; history from the retained Interlink journal, not a time window. */
export const Contacts = Schema.Struct({
  root: SessionID,
  contacts: Schema.Array(Contact),
}).annotate({ identifier: "AcfInterlinkContacts" })
export interface Contacts extends Schema.Schema.Type<typeof Contacts> {}

/** The display fields of one top-level session's native row: a projection, not a `Session.Info`. */
export const ContactHeader = Schema.Struct({
  sessionID: SessionID,
  projectID: Project.ID,
  title: Schema.String.pipe(optional),
  agent: Agent.ID.pipe(optional),
  time: Schema.Struct({ created: NonNegativeInt, updated: NonNegativeInt }),
}).annotate({ identifier: "AcfInterlinkView.ContactHeader" })
export interface ContactHeader extends Schema.Schema.Type<typeof ContactHeader> {}

/** The requested sessions that exist and are top-level; others are omitted. */
export const ContactHeaders = Schema.Struct({
  root: SessionID,
  headers: Schema.Array(ContactHeader),
}).annotate({ identifier: "AcfInterlinkContactHeaders" })
export interface ContactHeaders extends Schema.Schema.Type<typeof ContactHeaders> {}
