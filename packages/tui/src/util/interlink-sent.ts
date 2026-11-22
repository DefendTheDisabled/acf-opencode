import { Locale } from "./locale"
import { stringWidth } from "./string-width"

const kinds = new Set(["task", "return", "message", "cancel"])

export type InterlinkSent = {
  kind: string
  recipient?: string
  label: string
  verified: boolean
  /** ACF CP-ocp-121 C22: a User Task, whose recipient is the user rather than a session. */
  user?: true
}

const USER_TASK: Omit<InterlinkSent, "verified"> = { kind: "User Task", label: "the user", user: true }

/** The existing receipt marker and native destination, not a tool's name or model-written description, identify a send. */
export function interlinkSent(
  tool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown>,
): InterlinkSent | undefined {
  if (tool === "session_status") return undefined
  const marker = metadata.acf_interlink
  if (
    typeof marker === "object" &&
    marker !== null &&
    "sessions" in marker &&
    Array.isArray(marker.sessions) &&
    typeof metadata.kind === "string" &&
    kinds.has(metadata.kind) &&
    typeof metadata.recipient === "string" &&
    marker.sessions.includes(metadata.recipient)
  )
    return {
      kind: metadata.kind,
      recipient: metadata.recipient,
      label: typeof metadata.recipientLabel === "string" ? metadata.recipientLabel : metadata.recipient,
      verified: true,
    }
  // Before a native receipt exists only the known tool/input can name an attempted destination. Keep its ordinary
  // pending/error state; an argument is never promoted into a validated clickable recipient.
  if (tool !== "interlink") return undefined
  // ACF CP-ocp-121 C22: a User Task's receipt carries `user_task`. A sent one is a verified row to the user; a closed
  // one (an agent's cancel) is an ordinary tool row. Before its receipt, a call with `user: true` names the user.
  const userTask = metadata.user_task
  if (typeof userTask === "object" && userTask !== null && "action" in userTask)
    return userTask.action === "sent" ? { ...USER_TASK, verified: true } : undefined
  if (input.user === true) return { ...USER_TASK, verified: false }
  const kind =
    typeof input.cancel === "string"
      ? "cancel"
      : typeof input.kind === "string" && kinds.has(input.kind)
        ? input.kind
        : "message"
  const recipient = typeof input.sessionID === "string" ? input.sessionID : undefined
  return {
    kind,
    recipient,
    label: recipient ?? (input.target_project ? "new session (not yet known)" : "recipient not yet known"),
    verified: false,
  }
}

/** User-only current title, quoted on one line; the stored agent/session label remains the identity. No read is made. */
export function interlinkPeerLabel(label: string, title: string | undefined, width: number) {
  const line = (value: string) => JSON.stringify(value.replace(/\s+/gu, " ").trim()).slice(1, -1)
  const known = title?.trim()
  if (!known) return Locale.truncateWidth(line(label), width)
  if (width < 4) return Locale.truncateWidth(line(known), width)
  const quoted = `"${Locale.truncateWidth(line(known), Math.max(0, Math.min(40, Math.floor(width * 0.65)) - 2))}"`
  const remaining = width - stringWidth(quoted) - 3
  return remaining > 0 ? `${quoted} · ${Locale.truncateWidth(line(label), remaining)}` : quoted
}
