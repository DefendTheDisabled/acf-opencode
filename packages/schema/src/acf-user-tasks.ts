export * as AcfUserTasks from "./acf-user-tasks.js"

import { Event } from "./event.js"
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
