export * as AcfUserTasks from "./acf-user-tasks.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"

// CP-ocp-121: User Tasks, Interlink tasks whose recipient is the user.

/**
 * A User Task row changed: sent, closed, followed, answered or reopened. Live observation only, so a client that
 * missed one refreshes on reconnect. `sessionID` is the session that sent the task.
 */
export const Changed = Event.ephemeral({
  type: "interlink.user_tasks.changed",
  schema: { sessionID: SessionID },
})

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
