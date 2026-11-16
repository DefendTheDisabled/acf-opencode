export * as AcfInterlinkView from "./acf-interlink-view.js"

import { Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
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
