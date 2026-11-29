// ACF CP-ocp-121 C18-C21: User Task rows, the list's sections and where "go to message" lands. Pure, for the
// strip and bubble above the composer, the list, the home count and the session view.
import type { SessionMessageInfo } from "@opencode/client"
import type { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { Locale } from "./locale"
import { stringWidth } from "./string-width"

/**
 * The marks that tell a waiting item's kind, the same in the notice banner and the User Tasks list: a User Task, a
 * permission request, a question.
 */
export const USER_TASK_MARKS = { task: "◇", permission: "△", question: "?" } as const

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

/** How long ago, for a row that also gives the clock: "just now", "12m ago", "3h ago", "2d ago". */
export function userTaskAgo(at: number, now: number) {
  const age = userTaskAge(at, now)
  return age === "now" ? "just now" : `${age} ago`
}

/**
 * A time as the transcript's message footers show one: the clock today, else the clock and the date in the footer's
 * own form, so a row and a footer compare without converting.
 */
export function userTaskClock(at: number, now: number) {
  return new Date(at).toDateString() === new Date(now).toDateString() ? Locale.time(at) : Locale.datetime(at)
}

/** When, then how long ago: "2:05 PM · 12m ago". */
export function userTaskWhen(at: number, now: number) {
  return `${userTaskClock(at, now)} · ${userTaskAgo(at, now)}`
}

/** An open User Task's time in the list: when it was sent, and `· waiting` while its call waits on its form. */
export function userTaskSentLine(task: Pick<AcfUserTasks.Task, "created" | "waiting">, now: number) {
  return `sent ${userTaskWhen(task.created, now)}${task.waiting ? " · waiting" : ""}`
}

/**
 * The list's second line for an item, under its mark: its time, if it has one, then where it waits. At `width`
 * columns, where it waits is cut from its end so the time stays whole.
 */
export function userTaskRowDetail(when: string | undefined, where: string | undefined, width: number) {
  const indent = "  "
  if (when === undefined) return `${indent}${where ?? ""}`
  if (!where) return `${indent}${when}`
  const room = width - stringWidth(indent) - stringWidth(when) - stringWidth(" · ")
  if (room < 2) return `${indent}${when}`
  return `${indent}${when} · ${Locale.truncateWidth(where, room)}`
}

/**
 * A strip row, for a task of another session (§14.4 F4): `project folder · "session title" · subject · age`, ending
 * `· tab here` when that session is already a tab in this window. The agent is left out: since one-agent roles, every
 * Principal reads `principal`, here, in the bubble and in the list.
 */
export function userTaskLine(
  task: AcfUserTasks.Task,
  now: number,
  where: { readonly project?: string; readonly tab?: boolean } = {},
) {
  const title = oneLine(task.title ?? "")
  return [
    where.project || undefined,
    title ? JSON.stringify(title) : undefined,
    oneLine(task.subject),
    userTaskAge(task.created, now),
    where.tab ? "tab here" : undefined,
    // CP-ocp-123 4.12e: its call is waiting for the answer on a form.
    task.waiting ? "waiting" : undefined,
  ]
    .filter((item) => item !== undefined)
    .join(" · ")
}

/**
 * A bubble row, for a task of the viewed session: `subject · age`. The agent is left out: it is the viewed session's
 * own agent, which the footer already shows.
 */
export function userTaskOwnLine(task: AcfUserTasks.Task, now: number) {
  return [oneLine(task.subject), userTaskAge(task.created, now), ...(task.waiting ? ["waiting"] : [])].join(" · ")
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
 * The User Tasks list's two sections, in upstream's to-do states: what waits on the user (open User Tasks, permission
 * requests and other questions) and the User Tasks recently ended.
 */
export const USER_TASK_SECTIONS = {
  pending: "Pending",
  completed: "Completed",
} as const

/**
 * Each listed session's label, which names it on its rows: its title, or, when another listed session has the same
 * title or it has none, its title with the project's name and the end of its ID, so two sessions never read the same.
 */
export function userTaskSessionLabels(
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

/**
 * CP-ocp-125 4.5a: a Completed row's time: how the task ended, when, and how long ago. One whose call was undone was
 * cancelled by the undo, which no record dates.
 */
export function userTaskCompletedLine(item: AcfUserTasks.Ended, now: number) {
  if (item.ended === "gone") return "cancelled by undo"
  const how =
    item.ended === "cancelled"
      ? "cancelled by the agent"
      : item.by === "form"
        ? "answered on the form"
        : item.queued
          ? "answer queued"
          : "answered"
  return item.at === undefined ? how : `${how} ${userTaskWhen(item.at, now)}`
}

/** CP-ocp-125 4.5a: the toast for a Completed row whose call was undone. */
export const USER_TASK_UNDONE_NOTICE = "Its call was undone, so there is nothing to open"

/**
 * CP-ocp-125 4.5a (S4): the list's first line after a failed read: the list shown is the last one read, or none was.
 */
export function userTaskReadFailure(read: boolean) {
  return read ? "Couldn't read User Tasks; this is the last list read." : "Couldn't read User Tasks."
}

/** CP-ocp-123 4.12b: the line above the composer while a reply answers a User Task. */
export function userTaskReplyLine(subject: string) {
  return `↳ Replying to User Task: ${oneLine(subject)} · Esc to leave`
}

/** CP-ocp-123 4.12b: why an answer was not sent, for its toast. The draft is kept either way. */
export function userTaskAnswerRefusal(reason: AcfUserTasks.AnswerReason | undefined) {
  const why = {
    waiting: "it is waiting for an answer on its form",
    closed: "it is already closed",
    answered: "it is already answered",
    archived: "its session is archived",
    gone: "it no longer exists",
    undone: "the staged undo would remove its call",
    empty: "the answer is empty",
    conflict: "this message ID belongs to another message",
    disabled: "User Tasks are off on this service",
  }[reason ?? "gone"]
  return `Answer not sent: ${why}. The draft is kept.`
}

/** CP-ocp-123 4.12i: the line under an answer in the transcript, in the model tag's words. TUI text only. */
export function userTaskAnswerMark(subject: string) {
  return `${USER_TASK_MARKS.task} Answer to User Task ${JSON.stringify(oneLine(subject))}`
}

type Question = { question: string; header?: string; options: { label: string }[]; multiple?: boolean }

function questions(value: unknown): Question[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null) return []
    const entry = item as Record<string, unknown>
    if (typeof entry.question !== "string" || !Array.isArray(entry.options)) return []
    const options = entry.options.flatMap((option) =>
      typeof option === "object" && option !== null && typeof (option as { label?: unknown }).label === "string"
        ? [{ label: (option as { label: string }).label }]
        : [],
    )
    return [
      {
        question: entry.question,
        ...(typeof entry.header === "string" ? { header: entry.header } : {}),
        options,
        ...(entry.multiple === true ? { multiple: true } : {}),
      },
    ]
  })
}

/**
 * CP-ocp-123 4.12f: a User Task call's questions, read only, below its explanation: each question, then its options'
 * labels, with "(choose any)" where several may be chosen.
 */
export function userTaskQuestionLines(value: unknown) {
  return questions(value).flatMap((item) => [
    oneLine(item.question),
    `  ${[item.options.map((option) => oneLine(option.label)).join(" · "), item.multiple ? "(choose any)" : ""]
      .filter((part) => part !== "")
      .join("  ")}`,
  ])
}

/**
 * CP-ocp-123 4.12f: once a waiting User Task is answered on its form, its call row shows the answer, from the call's
 * `answer` metadata (one list of choices per field). An async answer is the user's own message instead.
 */
export function userTaskAnswerLine(answer: unknown, value: unknown) {
  if (!Array.isArray(answer) || !answer.every((field) => Array.isArray(field))) return
  const fields = answer as unknown[][]
  const text = (field: unknown[] | undefined) =>
    field && field.length > 0 ? field.map((item) => oneLine(String(item))).join(", ") : "Unanswered"
  const asked = questions(value)
  if (asked.length === 0) return `Answered: ${text(fields[0])}`
  return `Answered: ${asked.map((item, index) => `${oneLine(item.header ?? item.question)}: ${text(fields[index])}`).join("; ")}`
}

export type UserTaskLanding =
  | { readonly type: "message"; readonly messageID: string }
  /** Page older history and ask again. */
  | { readonly type: "older" }
  | { readonly type: "missing" }
  | { readonly type: "staged" }

/**
 * Where "go to message" lands in the loaded history, oldest first (C18 steps 3-5). It lands on the pointed message:
 * the step that made the call, whose row shows the explanation the call carries (§14.4). A message at or after a
 * staged undo's point is hidden, as the transcript hides it; one not yet loaded pages older history first.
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
  return { type: "message", messageID: input.messageID }
}

/** The plain notice for a "go to message" that cannot land. */
export function userTaskLandingNotice(type: "missing" | "staged") {
  return type === "staged"
    ? "The message this User Task points to is hidden by this session's staged undo."
    : "The message this User Task points to is no longer in this session."
}
