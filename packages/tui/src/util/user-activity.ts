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
 * How far one action reads (4.5d): one bounded request after another, until the pages read hold at least this many
 * entries (checked after each whole page), this many requests are made, or the log ends. Between requests the service
 * can run other sessions.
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
  /** How many chains of reads have begun. Every action and every refresh begins one, and only the latest applies. */
  readonly generation: number
  readonly pages: readonly ActivityPage[]
  /**
   * How many of `pages` the newest reads from the top installed. Pages past them were added by *Load older*: only then
   * is the view browsing, and a refresh offers Show newest instead of reading.
   */
  readonly head: number
  readonly status: FeedStatus
  /** The reads that last ended failed. The next action clears it when it is chosen, and so does a page installed. */
  readonly failed: boolean
  /** A refresh was decided while older pages were loaded: the view offers Show newest instead. */
  readonly stale: boolean
  /**
   * The last action found entries, counted from its latest restart from the top, or the last refresh that installed
   * did: only then may scrolling onto the end row read on. A refresh that fails or stops short leaves it as it was.
   */
  readonly added: boolean
  /** An action's reads are running: opening the view, *Load older* or Show newest. The view says so. */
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

/** One action's or one refresh's reads: what they have made and found, and the pages a refresh holds back. */
interface Chain {
  /** A refresh: not shown, and its pages are installed together only once they are complete. */
  readonly refresh: boolean
  /** Its pages are read from the top, so they are the head. */
  top: boolean
  /** Its next page replaces the view's pages instead of being added below them. */
  install: boolean
  /** The triggers heard when it began. */
  readonly heard: number
  /** The triggers heard when its latest read from the top was sent: what its pages can show. */
  seen: number
  /** The reads it has sent, `reload` restarts included: all count against one bound. */
  requests: number
  entries: number
  restarts: number
  held: ActivityPage[]
}

/**
 * The view's pages and their reads (4.5d), held to four rules.
 * - One runner, and the latest action wins. Opening the view, *Load older* and Show newest each begin a chain of reads
 *   that supersedes a running one at once, when it is chosen. A superseded chain's answer is dropped whole: it reads no
 *   further and never sets or clears what a later chain shows. One read is in flight at a time.
 * - A refresh is owed until one is installed. Each trigger is counted, and reads from the top that install pay for the
 *   triggers heard before their first request was sent. The first trigger arms one deadline that later ones don't move; a trigger
 *   heard while a chain runs waits for it to end. An action's end arms the deadline for a refresh still owed, and so
 *   does a refresh's that installed; a refresh that failed or stopped short arms it only for a trigger heard while it
 *   ran, so a service that is down isn't reread in a loop. What the deadline does is decided when it fires: with only
 *   the head installed it rereads it, with older pages it offers Show newest and reads nothing.
 * - Every read counts against its chain's bound of `requests`, a restart from the top after `reload` included. A chain
 *   stops once about `entries` entries are found, at that bound, or at the end of the log. An action shows each page
 *   as it comes; a refresh holds its pages back and installs them in one step, only when they are complete.
 * - A failure belongs to the chain that met it, and the next action clears it when it is chosen.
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
  const flags = { busy: false, disposed: false }
  const triggers = { heard: 0, seen: 0 }
  let cancel: (() => void) | undefined
  let current: Chain | undefined
  let next: { readonly chain: Chain; readonly cursor?: string } | undefined
  const set = (patch: Partial<FeedState>) => {
    state = { ...state, ...patch }
    input.changed?.(state)
  }
  const owed = () => triggers.heard > triggers.seen
  const heardSince = (chain: Chain) => triggers.heard > chain.heard
  const arm = () => {
    cancel = input.timer(fire, input.delay ?? USER_ACTIVITY_REFRESH_MS)
  }
  // A new chain supersedes the running one at once: the read it queued goes, and its answer in flight will be dropped.
  const begin = (kind: { readonly refresh: boolean; readonly top: boolean }): Chain => {
    const chain: Chain = {
      ...kind,
      install: kind.top,
      heard: triggers.heard,
      seen: triggers.heard,
      requests: 0,
      entries: 0,
      restarts: 0,
      held: [],
    }
    current = chain
    next = undefined
    set({ generation: state.generation + 1, ...(kind.refresh ? {} : { reading: true, failed: false }) })
    return chain
  }
  const request = (chain: Chain, cursor?: string) => {
    next = cursor === undefined ? { chain } : { chain, cursor }
    pump()
  }
  const end = (rearm: boolean) => {
    current = undefined
    if (state.reading) set({ reading: false })
    if (rearm && owed() && cancel === undefined) arm()
  }
  const install = (chain: Chain, pages: ActivityPage[]) => {
    triggers.seen = Math.max(triggers.seen, chain.seen)
    set({ pages, head: pages.length, status: "ready", failed: false, stale: false })
  }
  // An action keeps what it shows and says what it found; a refresh that stops short installs nothing.
  const finish = (chain: Chain) => {
    if (chain.refresh) return end(heardSince(chain))
    set({ added: chain.entries > 0 })
    end(true)
  }
  const apply = (chain: Chain, value: AcfUserActivity.Read | undefined) => {
    if (value === undefined) {
      set({ failed: true, ...(chain.refresh ? {} : { added: chain.entries > 0 }) })
      return end(!chain.refresh || heardSince(chain))
    }
    if (value.status === "disabled") {
      set({ status: "disabled", pages: [], head: 0, failed: false, stale: false, added: false })
      return end(false)
    }
    if (value.status === "reload") {
      // The record it read below has changed: read again from the top, within the same bound.
      if (chain.requests >= bounds.requests) return finish(chain)
      chain.restarts += 1
      chain.top = true
      chain.install = true
      chain.entries = 0
      chain.held = []
      return request(chain)
    }
    chain.entries += value.entries.length
    const on =
      value.more && value.cursor !== undefined && chain.entries < bounds.entries && chain.requests < bounds.requests
    if (chain.refresh) {
      chain.held.push(value)
      if (on) return request(chain, value.cursor)
      // Without a restart its reads span what the head's did; after one, only if they found enough or the log ended.
      const complete =
        chain.restarts === 0 || chain.entries >= bounds.entries || !value.more || value.cursor === undefined
      if (!complete) return finish(chain)
      install(chain, chain.held)
      set({ added: chain.entries > 0 })
      return end(true)
    }
    if (chain.install) {
      chain.install = false
      install(chain, [value])
    } else {
      const pages = [...state.pages, value]
      set({ pages, ...(chain.top ? { head: pages.length } : {}) })
    }
    if (on) return request(chain, value.cursor)
    finish(chain)
  }
  const pump = () => {
    if (flags.busy || flags.disposed || next === undefined) return
    const item = next
    next = undefined
    if (item.chain !== current) return
    flags.busy = true
    item.chain.requests += 1
    // A read from the top shows what was heard before it was sent, so that is what it pays for if it installs.
    if (item.cursor === undefined) item.chain.seen = triggers.heard
    void input.read(item.cursor === undefined ? {} : { cursor: item.cursor }).then(
      (value) => settle(item.chain, value),
      () => settle(item.chain, undefined),
    )
  }
  // Only the running chain's answer applies; then the next read goes out, which may be a later chain's first.
  const settle = (chain: Chain, value: AcfUserActivity.Read | undefined) => {
    flags.busy = false
    if (flags.disposed) return
    if (chain === current) apply(chain, value)
    pump()
  }
  const fire = () => {
    cancel = undefined
    // A running chain arms the deadline again when it ends.
    if (flags.disposed || current !== undefined || !owed()) return
    if (state.pages.length > state.head) return set({ stale: true })
    request(begin({ refresh: true, top: true }))
  }
  return {
    state: () => state,
    start() {
      if (flags.disposed) return
      request(begin({ refresh: false, top: true }))
    },
    /** An event that may change the log: a refresh is owed, and the deadline arms unless a chain runs or one is armed. */
    trigger() {
      if (flags.disposed) return
      triggers.heard += 1
      if (current === undefined && cancel === undefined) arm()
    },
    /** Reads on below the last page, superseding any reads running. */
    loadOlder() {
      const last = state.pages.at(-1)
      if (flags.disposed || !last?.more || last.cursor === undefined) return
      request(begin({ refresh: false, top: false }), last.cursor)
    },
    showNewest() {
      if (flags.disposed) return
      set({ stale: false })
      request(begin({ refresh: false, top: true }))
    },
    dispose() {
      flags.disposed = true
      next = undefined
      cancel?.()
      cancel = undefined
    },
  }
}
export type ActivityFeed = ReturnType<typeof createActivityFeed>
