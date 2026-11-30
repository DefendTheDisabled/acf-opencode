import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import type { RGBA } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { useBindings } from "@opentui/keymap/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { agentIdentityLabel, sessionAgentLabel } from "@opencode/client/profile-selection"
import { roleProfiles } from "@opencode/client/saved-agent"
import { DIALOG_LIST_INSET, dialogWidth, useDialog } from "../../ui/dialog"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useRoute, useRouteData } from "../../context/route"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import { useClipboard } from "../../context/clipboard"
import { useStorage } from "../../context/storage"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"
import { useConfig } from "../../config"
import { Locale } from "../../util/locale"
import { errorMessage } from "../../util/error"
import { interruptStep, usePreparedInterrupt } from "../../util/session-interrupt"
import { formatSessionIdShort } from "../../util/session-id"
import { stringWidth } from "../../util/string-width"
import { sessionStatusGutter } from "../../component/dialog-session-list"
import { Spinner } from "../../component/spinner"
import { DialogShellOutput } from "../../component/dialog-shell-output"
import { Keymap } from "../../context/keymap"
import { useSessionTerminals } from "../../context/session-terminals"
import { useInterlinkView } from "../../context/interlink"
import { useInterlinkContacts } from "../../context/interlink-contacts"
import { interlinkPartners, openTaskLine, peerTaskLine } from "../../util/interlink-view"
import { projectName } from "../../util/project"
import { sessionPath } from "./header"
import {
  familyShells,
  ShellView,
  syncFamilyShells,
  TerminalsView,
  UserActivityView,
  viewLabel,
  WindowViews,
  type FamilyShell,
  type SessionWindowView,
} from "./session-window"

// ACF CP-ocp-070 C6: the Session Tree — the whole family of the session on screen, for seeing and choosing. A
// re-derivation of v1's dialog (Groups 1c, 24, 25) on v2's DialogSelect. CP-ocp-101: it is the one window for
// subagents, shell commands and terminals, replacing upstream's bottom panel; Shell and Terminals are its other views.

export type SessionTreeInfo = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  projectID?: string
  model?: SessionInfo["model"]
  time: { created: number; updated: number }
}

export type SessionTreeRow<T extends SessionTreeInfo = SessionInfo> = {
  session: T
  depth: number
  prefix: string
}

export function treeStamp(time: number) {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}${Locale.effectiveClock() === "24h" ? "T" : " "}${Locale.time(time)}`
}

/** Fill only unseen ranks: later arrivals never lift a parent's held branch maximum while the tree is open. */
export function rankFamily<T extends SessionTreeInfo>(
  family: readonly T[],
  ranks: Map<string, number>,
  activity: (session: T) => number,
) {
  const children = new Map<string, T[]>()
  for (const session of family) {
    if (!session.parentID) continue
    const list = children.get(session.parentID) ?? []
    list.push(session)
    children.set(session.parentID, list)
  }
  const visiting = new Set<string>()
  const rank = (session: T): number => {
    const held = ranks.get(session.id)
    if (held !== undefined) return held
    const own = activity(session)
    if (visiting.has(session.id)) return own
    visiting.add(session.id)
    const value = (children.get(session.id) ?? []).reduce((value, child) => Math.max(value, rank(child)), own)
    visiting.delete(session.id)
    ranks.set(session.id, value)
    return value
  }
  family.forEach(rank)
}

/** Each session's children, newest rank first, creation and wrap-safe ID as tie-breaks. */
function childrenOf<T extends SessionTreeInfo>(sessions: readonly T[], rank: (session: T) => number) {
  const byParent = new Map<string, T[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const list = byParent.get(session.parentID) ?? []
    list.push(session)
    byParent.set(session.parentID, list)
  }
  return (id: string) =>
    (byParent.get(id) ?? []).toSorted(
      (a, b) => rank(b) - rank(a) || b.time.created - a.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
}

/** Root first, then depth-first. */
export function sessionTreeRows<T extends SessionTreeInfo>(
  sessions: readonly T[],
  rootID: string,
  rank = (session: T) => session.time.created,
): SessionTreeRow<T>[] {
  const children = childrenOf(sessions, rank)
  const root = sessions.find((session) => session.id === rootID)
  if (!root) return []
  const rows: SessionTreeRow<T>[] = []
  const seen = new Set<string>()
  const visit = (session: T, depth: number, indent: string, last: boolean) => {
    if (seen.has(session.id)) return
    seen.add(session.id)
    rows.push({ session, depth, prefix: depth === 0 ? "" : indent + (last ? "└─ " : "├─ ") })
    const next = depth === 0 ? "" : indent + (last ? "   " : "│  ")
    const list = children(session.id)
    list.forEach((child, index) => visit(child, depth + 1, next, index === list.length - 1))
  }
  visit(root, 0, "", true)
  return rows
}

// ACF CP-ocp-095: fold each parent's fully idle subagent branches into one row after its active ones.
const FOLD = "fold:"
const MORE = "more:"
const CONTACT_PAGE = 50
export type TreeFold = { key: string; members: string[]; last: number; open: boolean }
export type FoldedTreeRow<T extends SessionTreeInfo = SessionInfo> =
  | (SessionTreeRow<T> & { fold?: undefined; group?: string })
  | { fold: TreeFold; depth: number; prefix: string; session?: undefined; group?: undefined }

/**
 * A branch is active while any session in it is (`active`) or while it holds the session on screen (`keep`). A fold
 * is a filter, not a level: its row stands at the depth of the branches it hides, and an open one (its `key`, the
 * parent's ID, in `open`) shows them after it at the depth they have without a fold, connected in the order shown,
 * each row carrying that key as its `group`. Active and kept branches still come first, so only showing every branch
 * is sure to give the plain tree. `members` is every session in the folded branches; `last`, their latest update.
 * A lone idle session with no subagents is shown as itself.
 */
export function foldTreeRows<T extends SessionTreeInfo>(
  sessions: readonly T[],
  rootID: string,
  rank: (session: T) => number,
  active: (session: T) => boolean,
  open: ReadonlySet<string>,
  keep?: string,
): FoldedTreeRow<T>[] {
  const children = childrenOf(sessions, rank)
  const root = sessions.find((session) => session.id === rootID)
  if (!root) return []
  const busy = new Map<string, boolean>()
  const isBusy = (session: T): boolean => {
    const known = busy.get(session.id)
    if (known !== undefined) return known
    busy.set(session.id, false)
    const value = session.id === keep || active(session) || children(session.id).some(isBusy)
    busy.set(session.id, value)
    return value
  }
  const rows: FoldedTreeRow<T>[] = []
  const seen = new Set<string>()
  const visit = (session: T, depth: number, indent: string, last: boolean, group?: string) => {
    if (seen.has(session.id)) return
    seen.add(session.id)
    rows.push({ session, depth, prefix: depth === 0 ? "" : indent + (last ? "└─ " : "├─ "), group })
    const next = depth === 0 ? "" : indent + (last ? "   " : "│  ")
    const list = children(session.id)
    let idle = group ? [] : list.filter((child) => !isBusy(child))
    const members = new Map<string, T>()
    const collect = (item: T) => {
      if (members.has(item.id)) return
      members.set(item.id, item)
      children(item.id).forEach(collect)
    }
    idle.forEach(collect)
    // A fold of one session would save no row and hide its title.
    if (members.size < 2) idle = []
    const shown = idle.length === 0 ? list : list.filter(isBusy)
    shown.forEach((child, index) =>
      visit(child, depth + 1, next, index === shown.length - 1 && idle.length === 0, group),
    )
    if (idle.length === 0) return
    const expanded = open.has(session.id)
    const latest = [...members.values()].reduce((value, item) => Math.max(value, item.time.updated), 0)
    rows.push({
      fold: { key: session.id, members: [...members.keys()], last: latest, open: expanded },
      depth: depth + 1,
      prefix: next + (expanded ? "├─ " : "└─ "),
    })
    if (expanded) idle.forEach((child, index) => visit(child, depth + 1, next, index === idle.length - 1, session.id))
  }
  visit(root, 0, "", true)
  return rows
}

export function foldTitle(fold: TreeFold) {
  const count = fold.members.length
  return `${fold.open ? "▾" : "▸"} ${count} inactive session${count === 1 ? "" : "s"}`
}

/** Empty attention replies must not rebuild the tree. Row gutters still read each session's current request. */
export function pendingAttention(data: Pick<ReturnType<typeof useData>["session"], "permission" | "form">) {
  return createMemo(() => new Set([...data.permission.sessions(), ...data.form.sessions()]), new Set<string>(), {
    equals: (before, after) => before.size === after.size && [...before].every((id) => after.has(id)),
  })
}

/** Root rows keep their title; descendants read `Agent: title`, as v2's subagent panel names them. */
export function sessionTreeTitle(session: SessionTreeInfo, depth: number, identity?: string) {
  const title = withTimestampedFallback(session)
  if (identity) return `${identity} — ${title}`
  if (depth === 0) return title
  const match = title.match(/@(\w+) subagent/)
  const agent = session.agent ?? match?.[1]
  const clean = match
    ? title
        .replace(match[0], "")
        .replace(/\(\s*\)/, "")
        .trim() || title
    : title
  return agent ? `${Locale.titlecase(agent)}: ${clean}` : clean
}

// Sessions arrive in the store as they are created or visited, so after a restart, or when a subagent is opened
// directly, the family may be only partly loaded. Opening the tree reads what is missing: the session itself if
// absent, its missing ancestors, then the family a level at a time — for each session not yet expanded, its paged
// child list (its own info came in its parent's list), at most `WAVE_LIMIT` reads at once. ACF: a child list the store
// already holds costs no read. Of the reads, those that find subagents count against `limit`: leaves end the family, so
// they do not use it, but every read counts against `lookups`. The load stops before a wave once either is reached, or
// when the dialog closes; the sessions it found but did not check for subagents are then reported with the limit that
// stopped it. Rows settle after loading or 400 ms; the dialog reports loading and what it could not load.
export const FAMILY_LIMIT = 200
export const LOOKUP_LIMIT = 1000
export const WAVE_LIMIT = 200

export type FamilyLoad =
  | { state: "loading" }
  | { state: "done"; failed: number; stopped?: { limit: "family" | "lookups"; unchecked: number } }

export type FamilyStore = Pick<ReturnType<typeof useData>["session"], "get" | "list" | "root" | "sync" | "children">

export async function loadFamily(
  store: FamilyStore,
  sessionID: string,
  options: { limit?: number; lookups?: number; alive?: () => boolean } = {},
): Promise<FamilyLoad> {
  const limit = options.limit ?? FAMILY_LIMIT
  const lookups = options.lookups ?? LOOKUP_LIMIT
  const alive = options.alive ?? (() => true)
  // Sessions, not reads: a session whose ancestor read and family read both fail counts once.
  const failed = new Set<string>()
  const read = (id: string) =>
    store.sync(id).then(
      () => true,
      () => {
        failed.add(id)
        return false
      },
    )
  if (!store.get(sessionID)) await read(sessionID)
  const climbed = new Set([sessionID])
  let top = store.get(sessionID)
  while (alive() && top?.parentID && !climbed.has(top.parentID)) {
    const parentID = top.parentID
    climbed.add(parentID)
    if (!store.get(parentID) && !(await read(parentID))) break
    top = store.get(parentID)
  }
  const expanded = new Set<string>()
  const spent = { parents: 0, reads: 0 }
  // From the root, or from the highest session that could be read when an ancestor could not. Sessions found but not
  // yet expanded stay queued, so a cut-off family is reported as one.
  const root = store.root(sessionID) ?? sessionID
  let queue = [store.get(root) ? root : (top?.id ?? sessionID)]
  const open = () => spent.parents < limit
  while (alive() && queue.length > 0) {
    const held = queue.filter((id) => store.children.known(id))
    const read = open()
      ? queue.filter((id) => !store.children.known(id)).slice(0, Math.min(WAVE_LIMIT, lookups - spent.reads))
      : []
    const batch = [...held, ...read]
    if (batch.length === 0) break
    spent.reads += read.length
    for (const id of batch) expanded.add(id)
    const missed = new Set(await store.children.sync(batch))
    missed.forEach((id) => failed.add(id))
    const parents = new Set(batch.filter((id) => !missed.has(id)))
    const found = store
      .list()
      .filter((session) => session.parentID !== undefined && parents.has(session.parentID) && !expanded.has(session.id))
    const charged = new Set(read)
    spent.parents += new Set(
      found.flatMap((session) => (session.parentID && charged.has(session.parentID) ? [session.parentID] : [])),
    ).size
    queue = [...queue.filter((id) => !expanded.has(id)), ...found.map((session) => session.id)]
  }
  if (queue.length === 0 || !alive()) return { state: "done", failed: failed.size }
  return {
    state: "done",
    failed: failed.size,
    stopped: { limit: spent.parents >= limit ? "family" : "lookups", unchecked: queue.length },
  }
}

export type WindowRow =
  | (FoldedTreeRow<SessionTreeInfo> & { category?: string; more?: undefined })
  | {
      more: { key: string; count: number }
      category: string
      fold?: undefined
      session?: undefined
      group: string
      depth: number
      prefix: string
    }

/** Native folds over project-grouped display headers. Pages bound requested headers, not lifetime membership. */
export function contactTreeRows(
  sessions: readonly (SessionTreeInfo & { projectID: string })[],
  input: {
    ranks: Map<string, number>
    active: Map<string, boolean>
    live: (session: SessionTreeInfo) => boolean
    activity: (session: SessionTreeInfo) => number
    open: ReadonlySet<string>
    all: boolean
    pages: ReadonlyMap<string, number>
    project: (id: string) => string
  },
): WindowRow[] {
  const projects = new Map<string, SessionTreeInfo[]>()
  for (const session of sessions) {
    if (!input.ranks.has(session.id)) input.ranks.set(session.id, input.activity(session))
    // A contact that wakes beyond an unloaded page becomes visible, then holds its place until close.
    const live = input.live(session)
    if (!input.active.has(session.id) || live)
      input.active.set(session.id, input.active.get(session.id) === true || live)
    const list = projects.get(session.projectID) ?? []
    list.push(session)
    projects.set(session.projectID, list)
  }
  return [...projects]
    .toSorted((a, b) => input.project(a[0]).localeCompare(input.project(b[0])) || a[0].localeCompare(b[0]))
    .flatMap(([project, members]): WindowRow[] => {
      const key = `interlink:${project}`
      // ACF: a contact's subagents come with their parents; the count is of contacts.
      const category = `Interlink · ${input.project(project)} (${members.filter((session) => !session.parentID).length})`
      const root: SessionTreeInfo = { id: key, time: { created: 0, updated: 0 } }
      const open = input.all ? new Set([...input.open, key]) : input.open
      const rows = foldTreeRows(
        [root, ...members.map((session) => ({ ...session, parentID: session.parentID ?? key }))],
        key,
        (session) => input.ranks.get(session.id) ?? session.time.updated,
        (session) => input.active.get(session.id) === true,
        open,
      ).slice(1)
      const inactive = rows.flatMap((row) => (row.fold ? row.fold.members : []))
      const expanded = input.all || open.has(key)
      const count = input.pages.get(key) ?? CONTACT_PAGE
      const page = new Set(inactive.slice(0, count))
      const shown = rows.flatMap((row): WindowRow[] => {
        if (row.fold && input.all) return []
        if (row.session && row.group && !page.has(row.session.id)) return []
        return [{ ...row, category }]
      })
      if (expanded && inactive.length > count)
        shown.push({ more: { key, count: inactive.length - count }, category, group: key, depth: 1, prefix: "└─ " })
      return shown
    })
}

export function DialogSessionTree(
  props: {
    view?: SessionWindowView
    /** The server supports persistent terminals: the Terminals view is offered. */
    terminals?: boolean
    /** The terminal the session's right pane shows, if any. */
    visibleTerminalID?: string
    /** Gives the keyboard back to the prompt when a chosen terminal could not be shown. */
    restoreFocus?: () => void
  } = {},
) {
  const dialog = useDialog()
  const route = useRoute()
  const current = useRouteData("session")
  const data = useData()
  const client = useClient()
  const clipboard = useClipboard()
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  const dimensions = useTerminalDimensions()
  const config = useConfig()
  const renderer = useRenderer()
  const terminals = useSessionTerminals()
  const interlink = useInterlinkView(() => current.sessionID)
  const partners = createMemo(() => interlinkPartners(interlink()))
  const [settled, setSettled] = createSignal(false)
  const [contactsOpen, setContactsOpen] = createSignal(false)
  let selection: DialogSelectRef<string> | undefined
  let pressed: string | undefined

  const copy = (sessionID: string) => {
    pressed = undefined
    return void clipboard
      .write(sessionID)
      .then(() => toast.show({ message: "Session ID copied to clipboard!", variant: "success" }))
      .catch(() => toast.show({ message: "Failed to copy session ID", variant: "error" }))
  }

  // The family's root, or the highest session the store holds when an ancestor could not be read.
  const rootID = createMemo(() => {
    const root = data.session.root(current.sessionID) ?? current.sessionID
    if (data.session.get(root)) return root
    return sessionPath((id) => data.session.get(id), current.sessionID)[0]?.id ?? current.sessionID
  })
  const contacts = useInterlinkContacts(rootID, () => settled() && contactsOpen())
  const attention = (id: string) =>
    (data.session.permission.list(id)?.length ?? 0) > 0
      ? ("permission" as const)
      : (data.session.form.list(id)?.length ?? 0) > 0
        ? ("question" as const)
        : (false as const)
  const pending = pendingAttention(data.session)
  const ranks = new Map<string, number>()
  // CP-ocp-095: each session's activity when first seen, held like its rank so shown rows do not move while the tree
  // is open; the expanded folds; the fold each shown row belongs to and each fold's sessions. ctrl+a shows every
  // branch, or folds them again, as it toggles v2's subagent panel; like that panel's filter, the choice lasts for
  // this window.
  const active = new Map<string, boolean>()
  const [unfolded, setUnfolded] = createSignal<ReadonlySet<string>>(new Set())
  const [pages, setPages] = createSignal<ReadonlyMap<string, number>>(new Map())
  const [filter, updateFilter] = useStorage().memory("session-tree-fold", { initial: { all: false } })
  let groups = new Map<string, string>()
  let folds = new Map<string, string[]>()
  const live = (session: SessionInfo) => data.session.status(session.id) === "running" || pending().has(session.id)
  const treeRows = () => {
    const family = sessionTreeRows(data.session.list(), rootID()).map((row) => row.session)
    const now = Date.now()
    rankFamily(family, ranks, (session) => (data.session.status(session.id) === "running" ? now : session.time.updated))
    for (const session of family) if (!active.has(session.id)) active.set(session.id, live(session))
    const build = () =>
      foldTreeRows(
        family,
        rootID(),
        (session) => ranks.get(session.id) ?? session.time.updated,
        (session) => filter.all || active.get(session.id) === true,
        unfolded(),
        current.sessionID,
      )
    const rows = build()
    // A session that is active now never stays hidden in a fold of inactive ones; a shown one keeps its place.
    const shown = new Set(rows.flatMap((row) => (row.session ? [row.session.id] : [])))
    const woke = family.filter((session) => !shown.has(session.id) && !active.get(session.id) && live(session))
    if (woke.length === 0) return rows
    for (const session of woke) active.set(session.id, true)
    return build()
  }
  const contactRanks = new Map<string, number>()
  const contactActive = new Map<string, boolean>()
  // ACF: the contacts' subagents seen running or asking while the window is open.
  const below = new Set<string>()
  const profiled = createMemo(() => {
    const root = data.session.get(rootID())
    return roleProfiles(root ? data.location.agent.list(root.location) : undefined) === true
  })
  const partnerRows = createMemo(() => {
    if (!contacts.enabled()) return []
    const family = new Set(sessionTreeRows(data.session.list(), rootID()).map((row) => row.session.id))
    const open = new Set<string>(partners())
    const members = new Map<
      string,
      { sessionID: string; projectID: string; updated: number; agent?: string; model?: SessionInfo["model"] }
    >(contacts.members().map((item) => [item.sessionID, item]))
    // Pending open work already appeared in B5; it need not yet have a journal admission position.
    for (const task of interlink()?.tasks ?? []) {
      const other = task.other
      const cached = other ? data.session.get(other.sessionID) : undefined
      const projectID = other?.projectID ?? cached?.projectID
      if (other && projectID && !members.has(other.sessionID))
        members.set(other.sessionID, {
          sessionID: other.sessionID,
          projectID,
          updated: task.created,
          agent: profiled() && other.identity?.scope === "selection" ? other.identity.agentID : undefined,
          // An incoming attempt's served model is frozen sender history, not its current selection.
          model: other.identity?.scope === "selection" ? other.identity.selectedModel : undefined,
        })
    }
    const sessions = [...members.values()].flatMap((item) => {
      const cached = data.session.get(item.sessionID)
      if (family.has(item.sessionID) || cached?.parentID || contacts.deleted(item.sessionID)) return []
      const header = contacts.header(item.sessionID)
      return [
        {
          id: item.sessionID,
          projectID: item.projectID,
          title:
            cached?.title ??
            header?.title ??
            (!header && !cached ? `Session ${formatSessionIdShort(item.sessionID)}` : undefined),
          agent: cached?.agent ?? header?.agent ?? item.agent,
          model: cached ? cached.model : (header?.model ?? item.model),
          time: cached?.time ?? { created: header?.created ?? item.updated, updated: header?.updated ?? item.updated },
        },
      ]
    })
    // ACF: as the main section shows a family's, a contact's subagents that run or wait for an answer, with their
    // parents up to the contact; one seen keeps its row while the window is open. Only from sessions the store holds,
    // so a subagent under an intermediate parent it lacks (created before the client connected, idle since) is not
    // shown until that parent is held.
    const projects = new Map(sessions.map((session) => [session.id, session.projectID]))
    for (const id of [...data.session.active(), ...pending()]) if (projects.has(data.session.root(id))) below.add(id)
    const subagents = new Map<string, SessionInfo & { projectID: string }>()
    const add = (id: string | undefined, projectID: string) => {
      const session = id ? data.session.get(id) : undefined
      if (!session?.parentID || subagents.has(session.id)) return
      subagents.set(session.id, { ...session, projectID })
      add(session.parentID, projectID)
    }
    for (const id of below) {
      const projectID = projects.get(data.session.root(id))
      if (projectID) add(id, projectID)
    }
    const now = Date.now()
    return contactTreeRows([...sessions, ...subagents.values()], {
      ranks: contactRanks,
      active: contactActive,
      live: (session) =>
        open.has(session.id) || data.session.status(session.id) === "running" || attention(session.id) !== false,
      activity: (session) => (data.session.status(session.id) === "running" ? now : session.time.updated),
      open: unfolded(),
      all: filter.all,
      pages: pages(),
      project: (id) => projectName(data.project.get(id)) || id,
    })
  })
  const rowValue = (row: WindowRow) =>
    row.more ? MORE + row.more.key : row.fold ? FOLD + row.fold.key : row.session.id
  const synthetic = (id: string) => id.startsWith(FOLD) || id.startsWith(MORE)
  // ACF CP-ocp-122: a running session, or an idle one with subagents still running under it.
  const interruptible = (id: string) =>
    data.session.status(id) === "running" || interruptStep(data.session, id) === "subagents"
  const toggle = (key: string, expand = !unfolded().has(key)) => {
    if (unfolded().has(key) === expand) return
    const next = new Set(unfolded())
    if (expand) next.add(key)
    else next.delete(key)
    setUnfolded(next)
    if (!expand) selection?.moveTo(FOLD + key)
  }
  // Right expands the selected fold; Left closes the selected fold or the one the selected row is in.
  const arrow = (expand: boolean) => {
    const value = selection?.selected?.value
    if (!value) return
    const key = value.startsWith(FOLD) ? value.slice(FOLD.length) : expand ? undefined : groups.get(value)
    if (key) toggle(key, expand)
  }
  // Every fold closes. The selected session stays selected; a fold's row gives way to its first session, and a session
  // that folds away to its fold's row.
  const showAll = () => {
    const value = selection?.selected?.value
    const more = value?.startsWith(MORE) ? value.slice(MORE.length) : undefined
    const first = value?.startsWith(FOLD) ? folds.get(value.slice(FOLD.length))?.[0] : undefined
    updateFilter((draft) => (draft.all = !draft.all))
    setUnfolded(new Set<string>())
    options()
    const fold = value && !first ? [...folds].find(([, members]) => members.includes(value))?.[0] : undefined
    const next = first ?? (more === undefined ? (fold === undefined ? undefined : FOLD + fold) : FOLD + more)
    if (next) selection?.moveTo(next)
  }
  const [target, setTarget] = createSignal<string>()
  // A locale's morning day-period label can be wider than its evening one. This depends only on the clock setting.
  const stampWidth = createMemo(() =>
    Math.max(
      ...Array.from({ length: 24 }, (_, hour) => stringWidth(treeStamp(new Date(2026, 11, 28, hour, 58).getTime()))),
    ),
  )
  // Keep the array while only activity changes; live footers and markers read the store without rebuilding groups.
  let previous: { key: string; options: DialogSelectOption<string>[] } | undefined
  const options = createMemo(() => {
    if (!settled()) return []
    const rows: WindowRow[] = [...treeRows(), ...partnerRows()]
    groups = new Map(
      rows.flatMap((row) =>
        row.more
          ? [[MORE + row.more.key, row.more.key] as const]
          : row.group && row.session
            ? [[row.session.id, row.group] as const]
            : [],
      ),
    )
    folds = new Map(rows.flatMap((row) => (row.fold ? [[row.fold.key, row.fold.members] as const] : [])))
    // Dialog width less row chrome (12), stamp gap (1), short ID (13) and the widest clock stamp.
    const badgeWidth = rows.reduce(
      (width, row) =>
        Math.max(
          width,
          row.session && interlink()?.counts[row.session.id]?.open
            ? stringWidth(`◷${interlink()!.counts[row.session.id]!.open}`) + 1
            : 0,
        ),
      0,
    )
    const titleWidth = Math.max(
      interlink() ? 1 : 16,
      Math.min(dialogWidth("xlarge"), dimensions().width - 2) - 12 - 1 - 13 - stampWidth() - badgeWidth,
    )
    const titles = rows.map((row) => {
      if (row.more) return row.prefix + `${row.more.count} more inactive contacts`
      if (row.fold) return row.prefix + foldTitle(row.fold)
      // ACF: a contact's subagents are named as the family's are.
      if (row.category && row.depth === 1) {
        const identity =
          profiled() && row.session.projectID
            ? agentIdentityLabel(
                {
                  agent: row.session.agent,
                  model: row.session.model,
                  sessionID: row.session.id,
                  projectID: row.session.projectID,
                },
                true,
              )
            : undefined
        const agent = identity ?? (row.session.agent ? Locale.titlecase(row.session.agent) : undefined)
        return row.prefix + sessionTreeTitle(row.session, 0) + (agent ? ` · ${agent}` : "")
      }
      const cached = data.session.get(row.session.id)
      return (
        row.prefix +
        sessionTreeTitle(
          row.session,
          row.depth,
          cached ? sessionAgentLabel(data.location.agent.list(cached.location), cached, true) : undefined,
        )
      )
    })
    const key = [
      titleWidth,
      badgeWidth,
      ...rows.map((row, index) => `${rowValue(row)} ${row.fold?.last ?? ""} ${titles[index]} ${row.category ?? ""}`),
    ].join("\n")
    if (previous?.key === key) return previous.options
    const list = rows.map((row, index): DialogSelectOption<string> => {
      if (row.more)
        return {
          title: titles[index]!,
          value: MORE + row.more.key,
          category: row.category,
          titleWidth,
          gutter: () => <text> </text>,
        }
      if (row.fold) {
        // Padded by a short ID's width so the stamp lines up with the session rows' stamps.
        const stamp =
          " ".repeat(badgeWidth) +
          treeStamp(row.fold.last) +
          " ".repeat(1 + (row.category ? 13 : stringWidth(formatSessionIdShort(row.fold.key))))
        return {
          title: titles[index]!,
          value: FOLD + row.fold.key,
          category: row.category,
          titleWidth,
          footerView: (color: () => RGBA) => (
            <text fg={color()} wrapMode="none">
              {stamp}
            </text>
          ),
          gutter: () => <text> </text>,
        }
      }
      const id = row.session.id
      return {
        title: titles[index]!,
        value: id,
        category: row.category,
        titleWidth,
        footerView: (color: () => RGBA) => (
          <box flexDirection="row">
            <Show when={badgeWidth > 0}>
              <text fg={color()} wrapMode="none" width={badgeWidth}>
                {interlink()?.counts[id]?.open ? `◷${interlink()!.counts[id]!.open} ` : ""}
              </text>
            </Show>
            <text fg={color()} wrapMode="none">
              {treeStamp(
                data.session.get(id)?.time.updated ?? contacts.header(id)?.updated ?? row.session.time.updated,
              )}{" "}
            </text>
            <text
              fg={color()}
              wrapMode="none"
              onMouseUp={(event: { stopPropagation(): void }) => {
                event.stopPropagation()
                copy(id)
              }}
            >
              {formatSessionIdShort(id)}
            </text>
          </box>
        ),
        // A cell for every row, first match wins: ● the session on screen; v2's ! or ? when it waits for a permission
        // or an answer; a spinner while it runs. ● and the spinner use v1's primary, which v2 calls hue.interactive (theme
        // v1-migrate: interactive = v1 primary, step 200 = its colour); on the selected row, whose background is that same
        // colour in the default theme, they take the row's text colour instead.
        gutter: (color: RGBA) => {
          if (id === current.sessionID)
            return <text fg={color === theme.text.action.primary.focused ? color : theme.hue.interactive[200]}>●</text>
          const marker = attention(id)
          if (marker) return sessionStatusGutter(theme, marker, false)?.(color)
          if (data.session.status(id) === "running")
            return <Spinner color={color === theme.text.action.primary.focused ? color : theme.hue.interactive[200]} />
          return <text> </text>
        },
      }
    })
    previous = { key, options: list }
    return list
  })

  const [load, setLoad] = createSignal<FamilyLoad>({ state: "loading" })
  const [open, setOpen] = createSignal(true)
  onCleanup(() => setOpen(false))
  onMount(() => {
    dialog.setSize("xlarge")
    const settle = () => {
      if (!open() || settled()) return
      clearTimeout(timer)
      const rows = treeRows()
      setSettled(true)
      setTarget(
        data.session.get(current.sessionID)?.parentID
          ? current.sessionID
          : rows[1]
            ? rowValue(rows[1])
            : current.sessionID,
      )
    }
    const timer = setTimeout(settle, 400)
    onCleanup(() => clearTimeout(timer))
    for (const row of sessionTreeRows(data.session.list(), rootID())) {
      if (data.session.status(row.session.id) !== "running") continue
      data.session.invalidate(row.session.id)
      void data.session.sync(row.session.id).catch(() => undefined)
    }
    void loadFamily(data.session, current.sessionID, { alive: open }).then((value) => {
      if (!open()) return
      setLoad(value)
      settle()
    })
  })
  // The start is chosen once at settle: newest branch at the root, or the session on screen inside a subagent.
  const note = createMemo(() => {
    const value = load()
    if (value.state === "loading") return "Loading the family…"
    return (
      [
        ...(value.failed > 0 ? [`${value.failed} session${value.failed === 1 ? "" : "s"} could not be loaded`] : []),
        // ACF: which limit stopped the load, and what was left unknown: the sessions not checked for subagents.
        ...(value.stopped
          ? [
              `${value.stopped.limit === "family" ? `Load limit reached (${FAMILY_LIMIT})` : `Lookup limit reached (${LOOKUP_LIMIT})`}: ${value.stopped.unchecked} session${value.stopped.unchecked === 1 ? "" : "s"} not checked for subagents`,
            ]
          : []),
      ].join("\n") || undefined
    )
  })

  // CP-ocp-101: the window's views. Each view is its own list, mounted only while shown, so only its keys are live;
  // the family state above survives switching, and the tree's last selected row is restored on return.
  const [view, setShownView] = createSignal<SessionWindowView>(props.view ?? "sessions")
  // Leaving the tree or Shell remembers its row, which that view starts on when it is shown again in this window.
  const setView = (next: SessionWindowView) => {
    if (next === shown()) return
    if (shown() === "sessions") treeFocus = selection?.selected?.value ?? treeFocus
    if (shown() === "shell") shellFocus = shellSelection?.selected?.value ?? shellFocus
    setShownView(next)
  }
  const [output, setOutput] = createSignal<FamilyShell>()
  let treeFocus: string | undefined
  let shellFocus: string | undefined
  let shellSelection: DialogSelectRef<string> | undefined
  const family = createMemo(() => sessionTreeRows(data.session.list(), rootID()))
  const depths = createMemo(() => new Map(family().map((row) => [row.session.id, row.depth])))
  // Locations whose command list could not be read: their commands are missing from Shell, and Shell says so.
  const [unread, setUnread] = createSignal<ReadonlySet<string>>(new Set())
  createEffect(() =>
    syncFamilyShells(
      data,
      family().map((row) => row.session),
      (directory, ok) => {
        if (unread().has(directory) !== ok) return
        const next = new Set(unread())
        if (ok) next.delete(directory)
        else next.add(directory)
        setUnread(next)
      },
    ),
  )
  const shellNote = () => {
    const count = unread().size
    if (count === 0) return undefined
    return `Commands in ${count} location${count === 1 ? "" : "s"} could not be read and are not shown`
  }
  const shells = createMemo(() =>
    familyShells(
      data,
      family().map((row) => row.session.id),
    ),
  )
  const terminalCount = () => (props.terminals ? terminals.get(current.sessionID).terminals.length : 0)
  const views = createMemo(() => [
    { id: "sessions" as const, label: viewLabel("sessions", 0) },
    // ACF CP-ocp-125 4.5b: User Activity, second.
    { id: "user-activity" as const, label: viewLabel("user-activity", 0) },
    { id: "shell" as const, label: viewLabel("shell", shells().length) },
    ...(props.terminals ? [{ id: "terminals" as const, label: viewLabel("terminals", terminalCount()) }] : []),
  ])
  const shown = createMemo(() => (views().some((item) => item.id === view()) ? view() : "sessions"))
  const cycle = (step: 1 | -1) => {
    const list = views()
    const index = list.findIndex((item) => item.id === shown())
    setView(list[(index + step + list.length) % list.length]!.id)
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: output() === undefined,
    commands: [
      { bind: "tab", title: "Next view", group: "Dialog", run: () => cycle(1) },
      { bind: "shift+tab", title: "Previous view", group: "Dialog", run: () => cycle(-1) },
    ],
  }))
  // The output viewer opens in the window, over the Shell list, as upstream's opened over its panel: every way back
  // returns to that list. A text selection is cleared first, as the dialog's own Esc and Ctrl+C do.
  const back = () => {
    shellFocus = output()?.id
    setOutput(undefined)
    dialog.setCentered(false)
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 1,
    enabled: output() !== undefined,
    commands: [
      {
        bind: "escape,ctrl+c",
        title: "Back to shell commands",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) return renderer.clearSelection()
          back()
        },
      },
    ],
  }))
  const viewRow = () => {
    // DialogSelect's header uses both list insets and reserves the native three-cell "esc" beside titleView.
    const width = Math.max(0, Math.min(dialogWidth("xlarge"), dimensions().width - 2) - DIALOG_LIST_INSET * 2 - 3)
    const line = openTaskLine(interlink(), undefined, {
      title: (id) => data.session.get(id)?.title ?? contacts.header(id)?.title,
      width,
    })
    // ACF: CP-ocp-113 (CP 2.16): tasks sent to other services, by service; shown, never linked or counted here.
    const sent = peerTaskLine(
      interlink(),
      Math.max(0, Math.min(dialogWidth("xlarge"), dimensions().width - 2) - DIALOG_LIST_INSET * 2 - 3),
    )
    const tabs = <WindowViews views={views()} current={shown()} onSelect={setView} width={width} />
    if ((!line && !sent) || shown() !== "sessions") return tabs
    return (
      <box>
        {tabs}
        <Show when={line}>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {line}
          </text>
        </Show>
        <Show when={sent}>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {sent}
          </text>
        </Show>
      </box>
    )
  }
  const loadNote = () => <Show when={note()}>{(value) => <text fg={theme.text.muted}>{value()}</text>}</Show>
  const treeFooter = () => {
    if (!contacts.loading() && !contacts.problem()) return loadNote()
    return (
      <box>
        {loadNote()}
        <Show when={contacts.loading()}>
          <text fg={theme.text.muted}>Loading Interlink contacts…</text>
        </Show>
        <Show when={contacts.problem()}>
          <text fg={theme.text.muted}>Interlink contacts could not be loaded</text>
        </Show>
      </box>
    )
  }
  const shellFooter = () => (
    <Show when={note() || shellNote()}>
      <box>
        {loadNote()}
        <Show when={shellNote()}>{(value) => <text fg={theme.text.muted}>{value()}</text>}</Show>
      </box>
    </Show>
  )
  const label = (sessionID: string) => {
    const session = data.session.get(sessionID)
    return session
      ? sessionTreeTitle(
          session,
          depths().get(sessionID) ?? 1,
          sessionAgentLabel(data.location.agent.list(session.location), session, true),
        )
      : sessionID
  }

  // ACF: Ctrl+D is the Session Tree's action even when the low-detail transcript has not mounted the card.
  const interrupt = usePreparedInterrupt({
    sessions: data.session,
    selected: () => {
      const id = selection?.selected?.value
      return open() && shown() === "sessions" && id !== rootID() ? id : undefined
    },
    connected: () => client.connection.status() === "connected",
  })

  const treeView = () => {
    onMount(() => setContactsOpen(true))
    onCleanup(() => setContactsOpen(false))
    const list = treeList()
    // A viewed-session refresh can replace a named command's handler, so the list's own copy binding can resolve to
    // the route's "copy the session on screen". An inline binding keeps Copy tree-local; its priority puts it ahead of
    // the list's, whichever registered last, and it lives only while the tree is shown.
    useBindings(() => ({
      mode: "modal",
      priority: 1,
      bindings: config.data.keybinds.get("session.copy.id").map((binding) => ({
        ...binding,
        cmd: () => {
          const id = selection?.selected?.value
          if (id && !synthetic(id)) copy(id)
        },
      })),
    }))
    // Native mouse-up targets the row at release. Remember the row selected by mouse-down before it bubbles here.
    return (
      <box
        onMouseDown={(event) => {
          if (event.button === 0) pressed = selection?.selected?.value
        }}
        onMouseUp={() => {
          pressed = undefined
        }}
      >
        {list}
      </box>
    )
  }
  const treeList = () => (
    <DialogSelect
      ref={(value) => {
        selection = value
      }}
      title="Session Tree"
      titleView={viewRow()}
      options={options()}
      renderFilter={false}
      current={current.sessionID}
      focusTarget={treeFocus ?? target()}
      preserveSelection={settled()}
      emptyView={settled() ? undefined : <box />}
      footer={treeFooter()}
      footerHints={[{ title: "view", label: "tab" }]}
      onSelect={(option) => {
        const sessionID = pressed ?? option.value
        pressed = undefined
        if (sessionID.startsWith(FOLD)) return toggle(sessionID.slice(FOLD.length))
        if (sessionID.startsWith(MORE)) {
          const key = sessionID.slice(MORE.length)
          setPages((before) => new Map([...before, [key, (before.get(key) ?? CONTACT_PAGE) + CONTACT_PAGE]]))
          return
        }
        route.navigate({ type: "session", sessionID })
        dialog.clear()
      }}
      bindings={[
        { bind: "right", title: "Expand inactive sessions", group: "Dialog", run: () => arrow(true) },
        { bind: "left", title: "Collapse inactive sessions", group: "Dialog", run: () => arrow(false) },
      ]}
      actions={[
        {
          command: "session.copy.id",
          title: "copy ID",
          disabled: (option) => !option || synthetic(option.value),
          onTrigger: (option) => copy(option.value),
        },
        {
          command: "session.tree.interrupt",
          // ACF CP-ocp-122: one word, "interrupt", in every view (CP-ocp-101 §4 item 9). A running session first, alone
          // while subagents that would outlast it run under it; then those subagents, named in the title.
          title: (option) =>
            option && interruptStep(data.session, option.value) === "subagents" ? "interrupt subagents" : "interrupt",
          disabled: (option) =>
            !option || synthetic(option.value) || option.value === rootID() || !interruptible(option.value),
          onTrigger: (option) => {
            const sessionID = option.value
            if (synthetic(sessionID) || sessionID === rootID() || !interruptible(sessionID)) return
            // The session-only interrupt resumes pending input as the prompt's does; branch Stop is called as before.
            void interrupt(sessionID, (step) =>
              (step === "session"
                ? client.api.experimental.session.interruptOwn({ sessionID, resume: true })
                : client.api.session.interrupt({ sessionID })
              ).catch((error) =>
                toast.show({ title: "Interrupt failed", message: errorMessage(error), variant: "error" }),
              ),
            )
          },
        },
        {
          command: "session.tree.toggle-activity",
          title: () => (filter.all ? "fold inactive" : "show all"),
          bind: "ctrl+a",
          selection: "none",
          onTrigger: showAll,
        },
      ]}
    />
  )
  return (
    <Switch>
      <Match when={output()}>
        {(shell) => <DialogShellOutput shell={shell()} location={shell().location} onBack={back} />}
      </Match>
      <Match when={shown() === "shell"}>
        <ShellView
          titleView={viewRow()}
          shells={shells()}
          label={label}
          stamp={treeStamp}
          stampWidth={stampWidth()}
          focus={shellFocus}
          footer={shellFooter()}
          onOpen={setOutput}
          ref={(value) => {
            shellSelection = value
          }}
        />
      </Match>
      <Match when={shown() === "user-activity"}>
        <UserActivityView titleView={viewRow()} />
      </Match>
      <Match when={shown() === "terminals"}>
        <TerminalsView
          titleView={viewRow()}
          sessionID={current.sessionID}
          visibleTerminalID={props.visibleTerminalID}
          restoreFocus={props.restoreFocus}
        />
      </Match>
      <Match when={shown() === "sessions"}>{treeView()}</Match>
    </Switch>
  )
}

/**
 * CP-ocp-101: a session view's Session Tree window and the commands that open it or move among siblings. The window
 * belongs to the view: it closes when the view goes away. While it is open (`isOpen`) a question form arriving below it
 * is kept without keyboard: the form pushes its own key mode, which would otherwise take the window's keys. (A
 * permission needs nothing: its keys are base-mode ones, which wait under any dialog.)
 */
export function useSessionWindow(input: {
  session: () => SessionInfo | undefined
  terminals: () => boolean | undefined
  visibleTerminalID: () => string | undefined
  restoreFocus: () => void
}) {
  const dialog = useDialog()
  const data = useData()
  const renderer = useRenderer()
  const navigate = useRoute().navigate
  const key = Symbol("session-window")
  const [isOpen, setOpen] = createSignal(false)
  const open = (view?: SessionWindowView) => {
    // What had the keyboard, given back if a chosen terminal cannot be shown (the window then skips the dialog's own
    // hand-back): a permission's rejection editor, say, or else the prompt.
    const previous = dialog.stack.length === 0 ? renderer.currentFocusedRenderable : null
    // As the dialog's own hand-back does: never under a dialog opened since, and only to what is still on screen.
    const restore = () => {
      if (dialog.stack.length > 0) return
      for (let node = previous?.isDestroyed ? null : previous?.parent; node; node = node.parent)
        if (node === renderer.root) return previous?.focus()
      input.restoreFocus()
    }
    dialog.replace(
      () => (
        <DialogSessionTree
          view={view}
          terminals={input.terminals()}
          visibleTerminalID={input.visibleTerminalID()}
          restoreFocus={restore}
        />
      ),
      () => setOpen(false),
      { key, size: "xlarge" },
    )
    setOpen(true)
  }
  onCleanup(() => {
    if (dialog.key === key) dialog.clear()
  })
  const sibling = (direction: 1 | -1) => {
    const current = input.session()
    if (current?.parentID) {
      const siblings = data.session
        .list()
        .filter((item) => item.parentID === current.parentID)
        .toSorted((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const index = siblings.findIndex((item) => item.id === current.id)
      const next = siblings.length < 2 ? undefined : siblings[(index + direction + siblings.length) % siblings.length]
      if (next) navigate({ type: "session", sessionID: next.id })
    }
    dialog.clear()
  }
  const commands = () => [
    { title: "Session tree", id: "session.tree", group: "Session", run: () => open() },
    { title: "Shell commands", id: "session.shells", group: "Session", run: () => open("shell") },
    // ACF CP-ocp-125 4.5c: the window on User Activity.
    { title: "User Activity", id: "session.user_activity", group: "Session", run: () => open("user-activity") },
    {
      title: "Go to next sibling session",
      id: "session.child.next",
      group: "Session",
      palette: undefined,
      enabled: !!input.session()?.parentID,
      run: () => sibling(1),
    },
    {
      title: "Go to previous sibling session",
      id: "session.child.previous",
      group: "Session",
      palette: undefined,
      enabled: !!input.session()?.parentID,
      run: () => sibling(-1),
    },
  ]
  return { open, isOpen, commands }
}
