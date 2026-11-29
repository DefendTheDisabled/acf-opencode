export * as SessionInput from "./session-input.js"

import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionMessagesQuery } from "@opencode/protocol/groups/message"
import { Schema } from "effect"

export const Ref = Schema.Struct({ sessionID: Session.ID })
export const Note = Schema.Struct({
  ...Ref.fields,
  title: Schema.String.check(Schema.isPattern(/\S/)),
  body: Schema.String,
})
export const NoteResult = Schema.Struct({ id: SessionMessage.ID })
export const WithdrawNotice = Schema.Struct({
  ...Ref.fields,
  noticeID: SessionMessage.ID,
  key: Schema.String.check(Schema.isMinLength(1)),
})
export const WithdrawNoticeResult = Schema.Struct({
  status: Schema.Literals(["withdrawn", "delivered", "absent", "not-owner"]),
})
export const Messages = Schema.Struct({
  ...Ref.fields,
  limit: Schema.Number.pipe(Schema.optional),
  order: Schema.Literals(["asc", "desc"]).pipe(Schema.optional),
  type: SessionMessagesQuery.fields.type,
  afterSeq: Schema.Number.pipe(Schema.optional),
  cursor: Schema.Struct({ id: SessionMessage.ID, direction: Schema.Literals(["previous", "next"]) }).pipe(
    Schema.optional,
  ),
})
export type Messages = typeof Messages.Type

export const Changes = Schema.Struct({ ...Ref.fields, after: Schema.optional(Schema.String) })
export const ChangesRevisionResult = Schema.Struct({ revision: Schema.String })
export const ChangesResult = Schema.Struct({
  revision: Schema.String,
  reset: Schema.Boolean,
  entries: Schema.Array(Schema.Struct({ seq: Schema.Int, message: SessionMessage.Info })),
})
/** ACF (CP-ocp-094): `retired` counts the instruction updates taken out of the model's current view. */
export const RefreshInstructionsResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("refreshed"), retired: Schema.Int }),
  Schema.Struct({ status: Schema.Literal("unchanged") }),
])
