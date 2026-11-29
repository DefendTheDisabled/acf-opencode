import type { OpenCodeEvent } from "../promise/index.js"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"

/** CP-ocp-123 4.11: the server admitted nothing for this answer, for `reason`. */
export class UserTaskAnswerRefused extends Error {
  readonly reason: AcfUserTasks.AnswerReason | undefined
  constructor(reason: AcfUserTasks.AnswerReason | undefined) {
    super(`User Task answer not admitted: ${reason ?? "unknown"}`)
    this.name = "UserTaskAnswerRefused"
    this.reason = reason
  }
}

/**
 * CP-ocp-121 C16: whether an event should refresh the User Task list. A change to a User Task, a reconnect, and any
 * archive or unarchive always do: an unarchived session may hold tasks the list does not. A rename, move, delete or
 * committed undo does for a session the list holds, and for any session while the list's contents are not yet known
 * or its read is in flight, since that read may have captured a task the event has just removed. CP-ocp-125: the list
 * holds a session when an open or a recent task names it.
 */
export function userTaskRefresh(event: OpenCodeEvent, listed: (sessionID: string) => boolean, unsettled: boolean) {
  if (
    event.type === "interlink.user_tasks.changed" ||
    event.type === "server.connected" ||
    event.type === "session.archived" ||
    event.type === "session.unarchived"
  )
    return true
  if (
    event.type === "session.renamed" ||
    event.type === "session.moved" ||
    event.type === "session.deleted" ||
    event.type === "session.revert.committed"
  )
    return unsettled || listed(event.data.sessionID)
  return false
}

/** CP-ocp-125 4.4 (M7): whether the list holds the session, by an open task or a recent one. */
export function userTaskListed(list: AcfUserTasks.List, sessionID: string) {
  return (
    list.tasks.some((task) => task.sessionID === sessionID) ||
    list.recent.some((item) => item.task.sessionID === sessionID)
  )
}

/** Existing committed events only. Tool receipts are independent of the optional loaded transcript projection. */
export function interlinkSessions(event: OpenCodeEvent): readonly string[] {
  if (event.type === "session.tool.success") {
    const receipt = event.data.metadata?.acf_interlink
    if (typeof receipt !== "object" || receipt === null || !("sessions" in receipt)) return []
    return Array.isArray(receipt.sessions) ? receipt.sessions.filter((id): id is string => typeof id === "string") : []
  }
  if (event.type === "session.inbox.enqueued") {
    const item = event.data.item
    if (item.type !== "user" && item.type !== "synthetic") return []
    const origin = AcfOrigin.read(item.payload.metadata)
    // ACF: CP-ocp-113 (CP 2.16): a peer input also changes the holder's open work; its origin is decoded, not trusted.
    if (origin?.channel !== AcfOrigin.channels.interlink && origin?.channel !== AcfOrigin.channels.peer) return []
    return [event.data.sessionID]
  }
  if (
    event.type === "session.inbox.cancelled" ||
    event.type === "session.inbox.delivered" ||
    event.type === "session.deleted" ||
    event.type === "session.revert.committed" ||
    event.type === "session.execution.started" ||
    event.type === "session.execution.succeeded" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  )
    return [event.data.sessionID]
  return []
}
