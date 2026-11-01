export * as SessionTransfer from "./session-transfer.js"

import { Schema } from "effect"
import { Session } from "./session.js"
import { SessionMessage } from "./session-message.js"
import { AcfContextTransfer } from "./acf-context-transfer.js"

export interface Data extends Schema.Schema.Type<typeof Data> {}
export const Data = Schema.Struct({
  info: Session.Info,
  messages: Schema.Array(SessionMessage.Info),
  acfContext: AcfContextTransfer.Snapshot.pipe(Schema.optional),
}).annotate({ identifier: "SessionTransfer.Data" })
