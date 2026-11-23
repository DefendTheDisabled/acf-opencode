export * as AcfUserTasks from "./acf-user-tasks.js"

import { Schema } from "effect"
import { AcfAgentIdentity } from "./acf-agent-identity.js"
import { Event } from "./event.js"
import { Project } from "./project.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

// CP-ocp-121: User Tasks, Interlink tasks whose recipient is the user.

/** CP-ocp-121 P14: the longest stored subject, in code points. */
export const subjectLimit = 200

/**
 * CP-ocp-121 §14.3: the subject a User Task is listed by, from its call's input. `description` when it has text,
 * otherwise the first line of `prompt` that has text; whitespace runs collapsed, and cut at the limit with "…" rather
 * than refused. The explanation itself stays in the call's stored input. Core stores this; a terminal shows the same
 * subject on the call's row once the call runs.
 */
export const subject = (input: { readonly prompt?: string; readonly description?: string }) => {
  const source =
    input.description !== undefined && input.description.trim().length > 0
      ? input.description
      : ((input.prompt ?? "").split(/\r?\n/).find((line) => line.trim().length > 0) ?? "")
  const points = [...source.replace(/\s+/g, " ").trim()]
  return points.length > subjectLimit ? points.slice(0, subjectLimit - 1).join("") + "…" : points.join("")
}

/**
 * A User Task row changed: sent, closed, followed, answered or reopened. Live observation only, so a client that
 * missed one refreshes on reconnect. `sessionID` is the session that sent the task.
 */
export const Changed = Event.ephemeral({
  type: "interlink.user_tasks.changed",
  schema: { sessionID: SessionID },
})

/**
 * One open User Task whose session exists unarchived and whose message exists. `messageID` is the assistant message
 * the agent asks the user to review, and `callID` the call in it that sent the task (its tool part's ID), which a
 * message can hold more than one of; `sender` is the agent's identity frozen when it sent the task; `followed` is when
 * the user last followed it.
 */
export const Task = Schema.Struct({
  id: SessionMessage.ID,
  sessionID: SessionID,
  projectID: Project.ID,
  title: Schema.String.pipe(optional),
  sender: AcfAgentIdentity.Info.pipe(optional),
  messageID: SessionMessage.ID,
  callID: Schema.String.pipe(optional),
  subject: Schema.String,
  created: NonNegativeInt,
  followed: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "AcfUserTasks.Task" })
export interface Task extends Schema.Schema.Type<typeof Task> {}

/**
 * Open User Tasks across the service, newest first. `enabled` is false while Interlink is disabled or before any User
 * Task has been sent on this service; a client then offers nothing.
 */
export const List = Schema.Struct({
  enabled: Schema.Boolean,
  tasks: Schema.Array(Task),
}).annotate({ identifier: "AcfUserTasks.List" })
export interface List extends Schema.Schema.Type<typeof List> {}

/** Why a follow did not take: Interlink is disabled, or the task is not open, is archived or is gone. */
export const FollowReason = Schema.Literals(["disabled", "not-open", "archived", "gone"])
export type FollowReason = typeof FollowReason.Type

/**
 * A follow's outcome. `reason` is present exactly when `followed` is false. Except when `disabled`, a false result has
 * still cleared the session's previous follow, so the user's next terminal message there closes nothing.
 */
export const Follow = Schema.Struct({
  followed: Schema.Boolean,
  reason: FollowReason.pipe(optional),
}).annotate({ identifier: "AcfUserTasks.Follow" })
export interface Follow extends Schema.Schema.Type<typeof Follow> {}
