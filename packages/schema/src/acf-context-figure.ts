export * as AcfContextFigure from "./acf-context-figure.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { SessionID } from "./session-id.js"

export const Value = Schema.Struct({
  figure: Schema.Finite,
  limit: Schema.Finite,
  status: Schema.Literals(["active", "absent", "incompatible", "failing", "released"]),
}).annotate({ identifier: "AcfContextFigure.Value" })
export type Value = typeof Value.Type
export const Updated = Event.ephemeral({
  type: "context.figure",
  schema: { sessionID: SessionID, ...Value.fields },
})
