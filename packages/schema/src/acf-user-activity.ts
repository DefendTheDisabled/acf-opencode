export * as AcfUserActivity from "./acf-user-activity.js"

import { Schema } from "effect"
import { Project } from "./project.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

// CP-ocp-125: User Activity, a newest-first log of the user messages recorded as typed in the terminal, across every
// session on the service, with User Task answers given on their forms.

/** The most entries one page holds, and the default. */
export const pageLimit = 50
/**
 * The most `session_message` index entries one read examines (4.3 step 3). T5 measured reads of 2,000 whose records
 * were not in the file cache at 79-153 ms, about 55-76 µs an entry; this limit is fitted to that cost for about
 * 85-115 ms, a fit, not a measurement at this limit and not a bound. A view chains reads for more (4.5d).
 */
export const walkLimit = 1_500
/** The most `_acf_user_task` rows one read examines (4.3 step 2). */
export const formLimit = 500
/** The longest text an entry carries, in characters; a longer one is `cut`. */
export const textLimit = 4_000

/** The entry's session as it is now: a session can be renamed, moved or switched since. */
export const Session = Schema.Struct({
  title: Schema.String.pipe(optional),
  projectID: Project.ID,
  agent: Schema.String.pipe(optional),
  parentID: SessionID.pipe(optional),
  archived: Schema.Boolean,
}).annotate({ identifier: "AcfUserActivity.Session" })
export interface Session extends Schema.Schema.Type<typeof Session> {}

/**
 * A user message the terminal client sent (origin kind `user`), at its delivery. Its text, cut at `textLimit`; its
 * files' labels and its skills' names, never a file's body; `via` the slash command that sent it; `answers` the User
 * Task it answered, from its own link or, for a v0.8 reply, the task's stored one.
 */
export const Message = Schema.Struct({
  kind: Schema.Literal("message"),
  messageID: SessionMessage.ID,
  sessionID: SessionID,
  time: NonNegativeInt,
  text: Schema.String,
  cut: Schema.Literal(true).pipe(optional),
  files: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  via: Schema.String.pipe(optional),
  answers: Schema.Struct({ task: SessionMessage.ID, subject: Schema.String }).pipe(optional),
  session: Session,
}).annotate({ identifier: "AcfUserActivity.Message" })
export interface Message extends Schema.Schema.Type<typeof Message> {}

/** A User Task answered on its form, at the answer: `messageID` and `callID` name the call that asked it. */
export const Form = Schema.Struct({
  kind: Schema.Literal("form"),
  taskID: SessionMessage.ID,
  sessionID: SessionID,
  messageID: SessionMessage.ID,
  callID: Schema.String,
  time: NonNegativeInt,
  subject: Schema.String,
  session: Session,
}).annotate({ identifier: "AcfUserActivity.Form" })
export interface Form extends Schema.Schema.Type<typeof Form> {}

export const Entry = Schema.Union([Message, Form]).annotate({ identifier: "AcfUserActivity.Entry" })
export type Entry = typeof Entry.Type

/**
 * What one read used, against its limits (4.3 step 6). `candidates`: `session_message` index entries the walk visited
 * (`walkLimit`); `revisits`: index entries visited again to find the frontier; `bodies`: `user` records whose data it
 * read; `tasks`: `_acf_user_task` rows read (`formLimit`). Then one count per family of by-key lookup: `sessions`,
 * `forks`, `boundaries` (staged undos), `calls` (form answers' calls) and `links` (v0.8 replies' tasks).
 */
export const Spent = Schema.Struct({
  candidates: NonNegativeInt,
  revisits: NonNegativeInt,
  bodies: NonNegativeInt,
  tasks: NonNegativeInt,
  sessions: NonNegativeInt,
  forks: NonNegativeInt,
  boundaries: NonNegativeInt,
  calls: NonNegativeInt,
  links: NonNegativeInt,
}).annotate({ identifier: "AcfUserActivity.Spent" })
export interface Spent extends Schema.Schema.Type<typeof Spent> {}

/**
 * One read. `disabled`: the service's Interlink is off. `reload`: the cursor does not decode, or its boundary no longer
 * names the same record; read the first page again. `page`: the entries at or above the read's boundary, newest first,
 * at most `pageLimit`; `cursor` reads on below it and `through` is its time, both absent once the read reached the
 * oldest record; `more` is true exactly when a cursor is given. A page can hold fewer entries, or none, and still move
 * on.
 */
export const Read = Schema.Union([
  Schema.Struct({ status: Schema.Literal("disabled") }),
  Schema.Struct({ status: Schema.Literal("reload") }),
  Schema.Struct({
    status: Schema.Literal("page"),
    entries: Schema.Array(Entry),
    cursor: Schema.String.pipe(optional),
    through: NonNegativeInt.pipe(optional),
    more: Schema.Boolean,
    spent: Spent,
  }),
]).annotate({ identifier: "AcfUserActivity.Read" })
export type Read = typeof Read.Type
