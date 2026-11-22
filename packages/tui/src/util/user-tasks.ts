// ACF CP-ocp-121 C18-C21: User Task rows, list groups, follow outcomes and where "go to message" lands. Pure, for the
// strip and bubble above the composer, the list, the home count and the session view.
import type { SessionMessageInfo } from "@opencode/client"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"

/** Rows the strip and the bubble each show before a "+N more" that opens the list. */
export const VISIBLE_USER_TASKS = 3
/** Below this terminal height the strip and the bubble each collapse to one line, leaving room to the composer. */
export const USER_TASKS_COMPACT_HEIGHT = 20

/** One line: whitespace collapsed, as a row shows a subject or title. */
export function oneLine(value: string) {
  return value.replace(/\s+/gu, " ").trim()
}

/** A short age: "now", "5m", "3h", "2d". */
export function userTaskAge(created: number, now: number) {
  const minutes = Math.floor(Math.max(0, now - created) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** The agent that sent it, by its native ID (a configured name can change and can contain `:` or `@`). */
export function userTaskAgent(task: AcfUserTasks.Task) {
  return task.sender?.agentID ?? "an agent"
}

/** A strip row, for a task of another session: `agent · "session title" · subject · age`. */
export function userTaskLine(task: AcfUserTasks.Task, now: number) {
  const title = oneLine(task.title ?? "")
  return [
    userTaskAgent(task),
    title ? JSON.stringify(title) : undefined,
    oneLine(task.subject),
    userTaskAge(task.created, now),
  ]
    .filter((item) => item !== undefined)
    .join(" · ")
}

/** A bubble row, for a task of the viewed session: `agent · subject · age`. */
export function userTaskOwnLine(task: AcfUserTasks.Task, now: number) {
  return [userTaskAgent(task), oneLine(task.subject), userTaskAge(task.created, now)].join(" · ")
}

/** The one-line form of the strip (other sessions) or the bubble (this session), below the compact height. */
export function userTaskCountLine(count: number, where: "other" | "here") {
  const tasks = `${count} User Task${count === 1 ? "" : "s"}`
  if (where === "here") return `${tasks} here`
  return count === 1 ? `${tasks} in another session` : `${tasks} in other sessions`
}

/** The home count, with the list's key when one is bound. */
export function userTaskHomeLine(count: number, key: string | undefined) {
  return `${count} User Task${count === 1 ? "" : "s"}${key ? ` · ${key}` : ""}`
}

/**
 * The list's group label per session: its title, or, when another listed session has the same title or it has none,
 * its title with the project's name and the end of its ID, so two groups never read the same.
 */
export function userTaskGroups(
  tasks: readonly AcfUserTasks.Task[],
  project: (projectID: string) => string | undefined,
): Map<string, string> {
  const sessions = new Map(tasks.map((task) => [task.sessionID, task]))
  const titled = [...sessions.values()].reduce((counts, task) => {
    const title = oneLine(task.title ?? "")
    return title ? counts.set(title, (counts.get(title) ?? 0) + 1) : counts
  }, new Map<string, number>())
  return new Map(
    [...sessions.values()].map((task) => {
      const title = oneLine(task.title ?? "")
      if (title && titled.get(title) === 1) return [task.sessionID, title]
      const label = [title || "Untitled session", project(task.projectID), task.sessionID.slice(-6)]
        .filter((item) => item !== undefined && item !== "")
        .join(" · ")
      return [task.sessionID, label]
    }),
  )
}

/** What a follow that did not take means for the user's next message there, or nothing when it took. */
export function userTaskFollowNotice(result: AcfUserTasks.Follow) {
  if (result.followed) return
  const reason = {
    "not-open": "This User Task is already closed",
    archived: "This User Task's session is archived",
    gone: "This User Task's message no longer exists",
    disabled: "User Tasks are off on this service",
  }[result.reason ?? "gone"]
  return `${reason}; your next message there won't close a task.`
}

/** A follow whose request failed: the service may or may not have recorded it. */
export const USER_TASK_FOLLOW_UNKNOWN =
  "Couldn't confirm which User Task you're following; whether your next message there closes one is unknown."

export type UserTaskLanding =
  | { readonly type: "message"; readonly messageID: string }
  /** Page older history and ask again. */
  | { readonly type: "older" }
  | { readonly type: "missing" }
  | { readonly type: "staged" }

/**
 * Where "go to message" lands in the loaded history, oldest first (C18 steps 3-5). A message at or after a staged
 * undo's point is hidden, as the transcript hides it. A pointed step with no text of its own (a tool call alone) lands
 * on the nearest earlier assistant text of the same turn, paging older across a page boundary; the turn starts after
 * the last user or idle row. With none, it lands on the pointed message itself, never on another turn's text.
 */
export function userTaskLanding(input: {
  messages: readonly SessionMessageInfo[]
  messageID: string
  more: boolean
  revert?: string
}): UserTaskLanding {
  const index = input.messages.findIndex((message) => message.id === input.messageID)
  if (index === -1) return input.more ? { type: "older" } : { type: "missing" }
  const revert = input.revert ? input.messages.findIndex((message) => message.id === input.revert) : -1
  if (revert !== -1 && index >= revert) return { type: "staged" }
  if (written(input.messages[index]!)) return { type: "message", messageID: input.messageID }
  const before = input.messages.slice(0, index)
  const start = before.findLastIndex((message) => message.type === "user" || message.type === "idle")
  const text = before.findLastIndex((message, position) => position > start && written(message))
  if (text !== -1) return { type: "message", messageID: before[text]!.id }
  if (start === -1 && input.more) return { type: "older" }
  return { type: "message", messageID: input.messageID }
}

/** The plain notice for a "go to message" that cannot land. */
export function userTaskLandingNotice(type: "missing" | "staged") {
  return type === "staged"
    ? "The message this User Task points to is hidden by this session's staged undo."
    : "The message this User Task points to is no longer in this session."
}

function written(message: SessionMessageInfo) {
  return message.type === "assistant" && message.content.some((part) => part.type === "text" && part.text.trim() !== "")
}
