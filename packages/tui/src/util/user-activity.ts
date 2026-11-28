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
export const USER_ACTIVITY_READING = "Reading older activity…"
export const USER_ACTIVITY_LOADING = "Reading User Activity…"
/** Lines a collapsed entry shows of its text. */
export const USER_ACTIVITY_COLLAPSED = 2
/** How long after the first refresh trigger the view decides whether to reread (4.5d). */
export const USER_ACTIVITY_REFRESH_MS = 750
/**
 * How far one action reads (4.5d): one bounded request after another, until about this many entries are found, this
 * many requests are made, or the log ends. Between requests the service runs other sessions.
 */
export const USER_ACTIVITY_CHAIN = { entries: 20, requests: 10 } as const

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
  /** The installed pages' number: a read from the top starts a new one, an appended page keeps it. */
  readonly generation: number
  readonly pages: readonly ActivityPage[]
  /**
   * How many of `pages` the newest read from the top installed. Pages past them were added by *Load older*: only then
   * is the view browsing, and a refresh offers Show newest instead of reading.
   */
  readonly head: number
  readonly status: FeedStatus
  /** The latest read failed. */
  readonly failed: boolean
  /** A refresh was decided while older pages were loaded: the view offers Show newest instead. */
  readonly stale: boolean
  /** The last action's reads found entries: only then may scrolling onto the end row read on. */
  readonly added: boolean
  /** An action's reads are running: opening the view, *Load older*, Show newest or a `reload`. The view says so. */
  readonly reading: boolean
}

export const FEED_INITIAL: FeedState = {
  generation: 0,
  pages: [],
  head: 0,
  status: "loading",
  failed: false,
  stale: false,
  added: false,
  reading: false,
}

/**
 * A read the feed has queued: the first page from the top, a refresh's next page from the top (`cursor` below its
 * last), or the page below the view's last.
 */
export type FeedRequest =
  | { readonly kind: "fresh" }
  | { readonly kind: "head"; readonly generation: number; readonly cursor?: string }
  | { readonly kind: "load"; readonly generation: number; readonly index: number; readonly cursor: string }

/**
 * Whether a read still applies to the view (R3), checked before it is sent and when it answers: a fresh page always; a
 * refresh only to the generation it was issued for while that holds no page past its head; a load only while the page
 * it extends is still the last of its generation.
 */
export function feedAccepts(state: FeedState, request: FeedRequest) {
  if (request.kind === "fresh") return true
  if (request.generation !== state.generation) return false
  if (request.kind === "head") return state.pages.length <= state.head
  return state.pages.length - 1 === request.index && state.pages.at(-1)?.cursor === request.cursor
}

/** One action's or one refresh's reads: what they have made and found, and the pages a refresh holds back. */
interface Chain {
  /** It reads from the top: its pages are the head. */
  readonly top: boolean
  /** An action's: the view says it is reading. A refresh's is not shown. */
  readonly shown: boolean
  /** A refresh's pages, installed together when it ends. */
  readonly held?: ActivityPage[]
  requests: number
  entries: number
}

interface Queued {
  readonly request: FeedRequest
  readonly chain: Chain
}

/**
 * The view's pages and its reads (4.5d). One read runs at a time, in the order queued. Opening the view, *Load older*,
 * Show newest and a `reload` each make a chain of reads, one after another, until about `entries` entries are found,
 * `requests` reads are made, or the log ends; a refresh rereads the head the same way and installs it in one step when
 * it ends. Each read is bound to the pages it was issued for and dropped, before it is sent and when it answers, unless
 * they still hold, so a chain stops when the view's generation changes. The first trigger arms one deadline that later
 * ones do not move, and a trigger heard while a chain runs waits for it to end. What the deadline does is decided when
 * it fires: with only the head installed it rereads it, with older pages it offers Show newest and reads nothing.
 */
export function createActivityFeed(input: {
  readonly read: (request: { readonly cursor?: string }) => Promise<AcfUserActivity.Read>
  readonly timer: (run: () => void, ms: number) => () => void
  readonly changed?: (state: FeedState) => void
  readonly delay?: number
  readonly chain?: { readonly entries: number; readonly requests: number }
}) {
  const bounds = input.chain ?? USER_ACTIVITY_CHAIN
  let state = FEED_INITIAL
  const queue: Queued[] = []
  const flags = { busy: false, marked: false, disposed: false }
  let cancel: (() => void) | undefined
  let current: Chain | undefined
  const set = (patch: Partial<FeedState>) => {
    state = { ...state, ...patch }
    input.changed?.(state)
  }
  const valid = (item: Queued) => feedAccepts(state, item.request)
  const begin = (chain: Omit<Chain, "requests" | "entries">): Chain => {
    const value = { ...chain, requests: 0, entries: 0 }
    current = value
    set({ reading: chain.shown })
    return value
  }
  // The chain is over: a trigger heard meanwhile arms the deadline now.
  const end = (chain: Chain) => {
    if (current !== chain) return
    current = undefined
    if (state.reading) set({ reading: false })
    if (flags.marked && cancel === undefined) {
      flags.marked = false
      arm()
    }
  }
  // A refresh of this generation dropped because older pages were appended meanwhile: offer Show newest.
  const dropped = (item: Queued) => {
    if (item.request.kind === "head" && item.request.generation === state.generation) set({ stale: true })
    end(item.chain)
  }
  const install = (pages: ActivityPage[]) =>
    set({
      generation: state.generation + 1,
      pages,
      head: pages.length,
      status: "ready",
      failed: false,
      stale: false,
    })
  const apply = (item: Queued, value: AcfUserActivity.Read | undefined) => {
    const chain = item.chain
    chain.requests += 1
    if (value === undefined) {
      set({ failed: true })
      return end(chain)
    }
    if (value.status === "disabled") {
      set({ status: "disabled", pages: [], head: 0, failed: false, stale: false })
      return end(chain)
    }
    if (value.status === "reload") {
      end(chain)
      return fresh()
    }
    chain.entries += value.entries.length
    const on =
      value.more && value.cursor !== undefined && chain.entries < bounds.entries && chain.requests < bounds.requests
    const request = item.request
    if (request.kind === "head") {
      chain.held!.push(value)
      if (on) {
        queue.push({ request: { kind: "head", generation: request.generation, cursor: value.cursor }, chain })
        return
      }
      install(chain.held!)
      set({ added: chain.entries > 0 })
      return end(chain)
    }
    if (request.kind === "fresh") install([value])
    else
      set({
        pages: [...state.pages, value],
        failed: false,
        ...(chain.top ? { head: state.pages.length + 1 } : {}),
      })
    if (on) {
      queue.push({
        request: { kind: "load", generation: state.generation, index: state.pages.length - 1, cursor: value.cursor! },
        chain,
      })
      return
    }
    set({ added: chain.entries > 0 })
    end(chain)
  }
  const pump = () => {
    if (flags.busy || flags.disposed) return
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const item = next
      if (!valid(item)) {
        dropped(item)
        continue
      }
      flags.busy = true
      const cursor = item.request.kind === "fresh" ? undefined : item.request.cursor
      void input.read(cursor === undefined ? {} : { cursor }).then(
        (value) => settle(item, value),
        () => settle(item, undefined),
      )
      return
    }
  }
  const settle = (item: Queued, value: AcfUserActivity.Read | undefined) => {
    flags.busy = false
    if (flags.disposed) return
    if (valid(item)) apply(item, value)
    else dropped(item)
    pump()
  }
  const fire = () => {
    cancel = undefined
    if (flags.disposed) return
    // Browsing began, or an action's reads started, since the deadline was armed.
    if (current !== undefined) {
      flags.marked = true
      return
    }
    if (state.pages.length > state.head) return set({ stale: true })
    const chain = begin({ top: true, shown: false, held: [] })
    queue.push({ request: { kind: "head", generation: state.generation }, chain })
    pump()
  }
  const arm = () => {
    cancel = input.timer(fire, input.delay ?? USER_ACTIVITY_REFRESH_MS)
  }
  // Show newest, `reload` and the first read install a fresh head; reads queued for the old pages go with them.
  const fresh = () => {
    queue.length = 0
    const chain = begin({ top: true, shown: true })
    queue.push({ request: { kind: "fresh" }, chain })
    pump()
  }
  return {
    state: () => state,
    start: fresh,
    /** An event that may change the log: arms the deadline, or marks the view while a chain of reads runs. */
    trigger() {
      if (flags.disposed) return
      if (flags.busy || current !== undefined) {
        flags.marked = true
        return
      }
      if (cancel === undefined) arm()
    },
    /** Reads older pages, unless an action's reads are running. */
    loadOlder() {
      const last = state.pages.at(-1)
      if (flags.disposed || current?.shown || !last?.more || last.cursor === undefined) return
      const index = state.pages.length - 1
      const request = { kind: "load", generation: state.generation, index, cursor: last.cursor } as const
      queue.push({ request, chain: begin({ top: false, shown: true }) })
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
