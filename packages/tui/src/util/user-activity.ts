// ACF CP-ocp-125 4.5b and 4.5d: the User Activity view's text, its entries' lines, and the feed that holds its pages.
// Pure, so the view's schedules can be tested apart from a renderer.
import type { AcfUserActivity } from "@opencode/schema/acf-user-activity"
import { wrapRows } from "./user-task-form"
import { oneLine, userTaskAnswerMark } from "./user-tasks"

export const USER_ACTIVITY_OFF = "User Activity is off on this service."
export const USER_ACTIVITY_FAILED = "Couldn't read User Activity."
export const USER_ACTIVITY_LABELS_NOTE = "Titles, projects and agents are as they are now."
export const USER_ACTIVITY_REST = "… the rest opens in the session (Enter)"
export const USER_ACTIVITY_NEWER = "Newer activity may be listed · Show newest"
export const USER_ACTIVITY_END = "No older recorded activity"
export const USER_ACTIVITY_DELETED = "Its session was deleted"
/** Lines a collapsed entry shows of its text. */
export const USER_ACTIVITY_COLLAPSED = 2
/** How long after the first refresh trigger the view decides whether to reread (4.5d). */
export const USER_ACTIVITY_REFRESH_MS = 750

export type ActivityPage = Extract<AcfUserActivity.Read, { status: "page" }>

/** An entry's key in the list: its message, or its task for a form answer. */
export const activityKey = (entry: AcfUserActivity.Entry) =>
  entry.kind === "message" ? `m:${entry.messageID}` : `f:${entry.taskID}`

/** When an entry was delivered: the time today, else the date and time. */
export function activityStamp(time: number, now: number) {
  const date = new Date(time)
  const clock = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  return date.toDateString() === new Date(now).toDateString() ? clock : `${date.toLocaleDateString()} ${clock}`
}

/** The end row while older entries may remain: how far back the read reached. */
export function activityLoadOlder(through: number | undefined, now: number) {
  return through === undefined ? "Load older" : `Read back to ${activityStamp(through, now)}. Load older`
}

/** An entry's header: when, the session's current title, project and agent, and what kind of message it was. */
export function activityHeader(entry: AcfUserActivity.Entry, project: string | undefined, now: number) {
  const parts = [
    activityStamp(entry.time, now),
    JSON.stringify(oneLine(entry.session.title ?? "") || "Untitled session"),
    ...(project ? [project] : []),
    ...(entry.session.agent ? [entry.session.agent] : []),
    ...(entry.session.archived ? ["archived"] : []),
    ...(entry.session.parentID ? ["subagent session"] : []),
    ...(entry.kind === "message" && entry.via ? [`via /${entry.via}`] : []),
  ]
  return parts.join(" · ")
}

/**
 * The rows an expanded entry may use, header included, wherever DialogSelect places it (4.5b): the list's visible
 * height (half the terminal less 6), less the row new designs reserve for "…" when more lies below. Keyboard movement
 * centres the selected row, and the view centres an entry it expands, so the rows from its top down are sure to be on
 * screen: from the centre, or from higher when fewer than half the rows lie above it (`above`) and the list cannot
 * scroll that far. Below the centre, the list's end stops the scroll with the entry above it.
 */
export function activityRoom(terminalHeight: number, newDesigns: boolean, above: number) {
  const visible = Math.max(1, Math.floor(terminalHeight / 2) - 6 - (newDesigns ? 1 : 0))
  return visible - Math.min(Math.max(0, above), Math.floor(visible / 2))
}

/**
 * An entry's detail lines at `width` columns: the User Task mark, its text (two lines and a count collapsed; expanded,
 * as many as `room` leaves after the header and the other lines), its files and skills, and, when the expanded text
 * stops short of the whole message, the line that says the rest opens in the session. `clipped` is whether it does.
 */
export function activityLines(
  entry: AcfUserActivity.Entry,
  options: { readonly expanded: boolean; readonly width: number; readonly room: number },
) {
  const mark =
    entry.kind === "form"
      ? [`◇ Answered on the form: ${JSON.stringify(oneLine(entry.subject))}`]
      : entry.answers
        ? [userTaskAnswerMark(entry.answers.subject)]
        : []
  if (entry.kind === "form") return { lines: mark, clipped: false }
  const attached = [
    ...(entry.files.length ? [`files: ${entry.files.join(", ")}`] : []),
    ...(entry.skills.length ? [`skills: ${entry.skills.join(", ")}`] : []),
  ]
  const attachments = attached.length ? [attached.join(" · ")] : []
  const rows = entry.text === "" ? [] : wrapRows(entry.text, options.width)
  if (!options.expanded) {
    const shown = rows.slice(0, USER_ACTIVITY_COLLAPSED)
    const more = rows.length - shown.length
    return {
      lines: [...mark, ...shown, ...(more > 0 ? [`+${more} more line${more === 1 ? "" : "s"}`] : []), ...attachments],
      clipped: false,
    }
  }
  // The header takes one row.
  const budget = Math.max(0, options.room - 1)
  if (mark.length + rows.length + attachments.length <= budget && !entry.cut)
    return { lines: [...mark, ...rows, ...attachments], clipped: false }
  // Short of the whole text: the mark, the attachments line and the pointer to the session keep their rows and the
  // text has what is left; with too little room for those, they go from the end, and the footer's hint says the rest
  // opens in the session.
  const fixed = [...mark, ...attachments, USER_ACTIVITY_REST]
  if (budget < fixed.length) return { lines: fixed.slice(0, budget), clipped: true }
  const text = rows.slice(0, budget - fixed.length)
  return { lines: [...mark, ...text, ...attachments, USER_ACTIVITY_REST], clipped: true }
}

export type FeedStatus = "loading" | "ready" | "disabled"

export interface FeedState {
  /** The installed chain's number: a fresh first page starts a new one, an appended page keeps it. */
  readonly generation: number
  readonly pages: readonly ActivityPage[]
  readonly status: FeedStatus
  /** The latest read failed. */
  readonly failed: boolean
  /** A refresh was decided while older pages were loaded: the view offers Show newest instead. */
  readonly stale: boolean
  /** The last page read added entries: only then may scrolling onto the end row read another. */
  readonly added: boolean
}

export const FEED_INITIAL: FeedState = {
  generation: 0,
  pages: [],
  status: "loading",
  failed: false,
  stale: false,
  added: false,
}

/** A read the feed has queued: a fresh first page, a refresh of a one-page view, or the page below its last. */
export type FeedRequest =
  | { readonly kind: "fresh" }
  | { readonly kind: "head"; readonly generation: number }
  | { readonly kind: "load"; readonly generation: number; readonly index: number; readonly cursor: string }

/**
 * Whether a read still applies to the view (R3), checked before it is sent and when it answers: a fresh page always; a
 * refresh only to the generation it was issued for while that holds no more than its first page; a load only while the
 * page it extends is still the last of its generation.
 */
export function feedAccepts(state: FeedState, request: FeedRequest) {
  if (request.kind === "fresh") return true
  if (request.generation !== state.generation) return false
  if (request.kind === "head") return state.pages.length <= 1
  return state.pages.length - 1 === request.index && state.pages.at(-1)?.cursor === request.cursor
}

/**
 * The view's pages and its reads (4.5d). One read runs at a time, in the order queued. Each is bound to the pages it
 * was issued for and dropped, before it is sent and when it answers, unless they still hold: a refresh only while the
 * view holds its generation and no more than its first page; a load only while the page it extends is still the last
 * of that generation. The first trigger arms one deadline that later ones do not move; what it does is decided when it
 * fires: with only the first page installed it rereads it, with older pages it offers Show newest and reads nothing.
 */
export function createActivityFeed(input: {
  readonly read: (request: { readonly cursor?: string }) => Promise<AcfUserActivity.Read>
  readonly timer: (run: () => void, ms: number) => () => void
  readonly changed?: (state: FeedState) => void
  readonly delay?: number
}) {
  let state = FEED_INITIAL
  const queue: FeedRequest[] = []
  const flags = { busy: false, marked: false, disposed: false }
  let cancel: (() => void) | undefined
  const set = (patch: Partial<FeedState>) => {
    state = { ...state, ...patch }
    input.changed?.(state)
  }
  const valid = (request: FeedRequest) => feedAccepts(state, request)
  // A refresh of this generation dropped because older pages were appended meanwhile: offer Show newest.
  const dropped = (request: FeedRequest) => {
    if (request.kind === "head" && request.generation === state.generation) set({ stale: true })
  }
  const install = (page: ActivityPage) =>
    set({
      generation: state.generation + 1,
      pages: [page],
      status: "ready",
      failed: false,
      stale: false,
      added: page.entries.length > 0,
    })
  const apply = (request: FeedRequest, value: AcfUserActivity.Read | undefined) => {
    if (value === undefined) return set({ failed: true })
    if (value.status === "disabled") return set({ status: "disabled", pages: [], failed: false, stale: false })
    if (value.status === "reload") return fresh()
    if (request.kind === "load")
      return set({ pages: [...state.pages, value], failed: false, added: value.entries.length > 0 })
    install(value)
  }
  const pump = () => {
    if (flags.busy || flags.disposed) return
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const request = next
      if (!valid(request)) {
        dropped(request)
        continue
      }
      flags.busy = true
      void input.read(request.kind === "load" ? { cursor: request.cursor } : {}).then(
        (value) => settle(request, value),
        () => settle(request, undefined),
      )
      return
    }
  }
  const settle = (request: FeedRequest, value: AcfUserActivity.Read | undefined) => {
    flags.busy = false
    if (flags.disposed) return
    if (valid(request)) apply(request, value)
    else dropped(request)
    // A trigger heard during the read arms the deadline once it has settled.
    if (flags.marked && cancel === undefined) {
      flags.marked = false
      arm()
    }
    pump()
  }
  const fire = () => {
    cancel = undefined
    if (flags.disposed) return
    if (state.pages.length > 1) return set({ stale: true })
    queue.push({ kind: "head", generation: state.generation })
    pump()
  }
  const arm = () => {
    cancel = input.timer(fire, input.delay ?? USER_ACTIVITY_REFRESH_MS)
  }
  // Show newest, `reload` and the first read install a fresh first page; loads queued for the old pages go with them.
  const fresh = () => {
    for (let index = queue.length - 1; index >= 0; index--) if (queue[index]!.kind === "load") queue.splice(index, 1)
    queue.push({ kind: "fresh" })
    pump()
  }
  return {
    state: () => state,
    start: fresh,
    /** An event that may change the log: arms the deadline, or marks the view while a read runs. */
    trigger() {
      if (flags.disposed) return
      if (flags.busy) {
        flags.marked = true
        return
      }
      if (cancel === undefined) arm()
    },
    loadOlder() {
      const last = state.pages.at(-1)
      if (flags.disposed || !last?.more || last.cursor === undefined) return
      const index = state.pages.length - 1
      if (queue.some((item) => item.kind === "load" && item.generation === state.generation && item.index === index))
        return
      queue.push({ kind: "load", generation: state.generation, index, cursor: last.cursor })
      pump()
    },
    showNewest() {
      if (flags.disposed) return
      set({ stale: false })
      fresh()
    },
    dispose() {
      flags.disposed = true
      cancel?.()
      cancel = undefined
    },
  }
}
export type ActivityFeed = ReturnType<typeof createActivityFeed>
