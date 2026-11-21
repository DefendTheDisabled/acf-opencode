import type { OpenCodeEvent } from "../promise/index.js"
import { AcfOrigin } from "@opencode/schema/acf-origin"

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
