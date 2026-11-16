import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import type { RGBA } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { useBindings } from "@opentui/keymap/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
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
import { formatSessionIdShort } from "../../util/session-id"
import { stringWidth } from "../../util/string-width"
import { sessionStatusGutter } from "../../component/dialog-session-list"
import { Spinner } from "../../component/spinner"
import { DialogShellOutput } from "../../component/dialog-shell-output"
import { Keymap } from "../../context/keymap"
import { useSessionTerminals } from "../../context/session-terminals"
import { useInterlinkView } from "../../context/interlink"
import { interlinkPartners, openTaskLine } from "../../util/interlink-view"
import { projectName } from "../../util/project"
import { sessionPath } from "./header"
import {
  familyShells,
  ShellView,
  syncFamilyShells,
  TerminalsView,
  viewLabel,
  WindowViews,
  type FamilyShell,
  type SessionWindowView,
} from "./session-window"

// ACF CP-ocp-070 C6: the Session Tree — the whole family of the session on screen, for seeing and choosing. A
// re-derivation of v1's dialog (Groups 1c, 24, 25) on v2's DialogSelect. CP-ocp-101: it is the one window for
// subagents, shell commands and terminals, replacing upstream's bottom panel; Shell and Terminals are its other views.

export type SessionTreeRow = {
  session: SessionInfo
  depth: number
  prefix: string
}

export function treeStamp(time: number) {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}${Locale.effectiveClock() === "24h" ? "T" : " "}${Locale.time(time)}`
}

/** Fill only unseen ranks: later arrivals never lift a parent's held branch maximum while the tree is open. */
export function rankFamily(
  family: readonly SessionInfo[],
  ranks: Map<string, number>,
  activity: (session: SessionInfo) => number,
) {
  const children = new Map<string, SessionInfo[]>()
  for (const session of family) {
    if (!session.parentID) continue
    const list = children.get(session.parentID) ?? []
    list.push(session)
    children.set(session.parentID, list)
  }
  const visiting = new Set<string>()
  const rank = (session: SessionInfo): number => {
    const held = ranks.get(session.id)
    if (held !== undefined) return held
    const own = activity(session)
    if (visiting.has(session.id)) return own
    visiting.add(session.id)
    const value = Math.max(own, ...(children.get(session.id) ?? []).map(rank))
    visiting.delete(session.id)
    ranks.set(session.id, value)
    return value
  }
  family.forEach(rank)
}

/** Each session's children, newest rank first, creation and wrap-safe ID as tie-breaks. */
function childrenOf(sessions: readonly SessionInfo[], rank: (session: SessionInfo) => number) {
  const byParent = new Map<string, SessionInfo[]>()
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
export function sessionTreeRows(
  sessions: readonly SessionInfo[],
  rootID: string,
  rank = (session: SessionInfo) => session.time.created,
): SessionTreeRow[] {
  const children = childrenOf(sessions, rank)
  const root = sessions.find((session) => session.id === rootID)
  if (!root) return []
  const rows: SessionTreeRow[] = []
  const seen = new Set<string>()
  const visit = (session: SessionInfo, depth: number, indent: string, last: boolean) => {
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
export type TreeFold = { key: string; members: string[]; last: number; open: boolean }
export type FoldedTreeRow =
  | (SessionTreeRow & { fold?: undefined; group?: string })
  | { fold: TreeFold; depth: number; prefix: string; session?: undefined; group?: undefined }

/**
 * A branch is active while any session in it is (`active`) or while it holds the session on screen (`keep`). A fold
 * is a filter, not a level: its row stands at the depth of the branches it hides, and an open one (its `key`, the
 * parent's ID, in `open`) shows them after it at the depth they have without a fold, connected in the order shown,
 * each row carrying that key as its `group`. Active and kept branches still come first, so only showing every branch
 * is sure to give the plain tree. `members` is every session in the folded branches; `last`, their latest update.
 * A lone idle session with no subagents is shown as itself.
 */
export function foldTreeRows(
  sessions: readonly SessionInfo[],
  rootID: string,
  rank: (session: SessionInfo) => number,
  active: (session: SessionInfo) => boolean,
  open: ReadonlySet<string>,
  keep?: string,
): FoldedTreeRow[] {
  const children = childrenOf(sessions, rank)
  const root = sessions.find((session) => session.id === rootID)
  if (!root) return []
  const busy = new Map<string, boolean>()
  const isBusy = (session: SessionInfo): boolean => {
    const known = busy.get(session.id)
    if (known !== undefined) return known
    busy.set(session.id, false)
    const value = session.id === keep || active(session) || children(session.id).some(isBusy)
    busy.set(session.id, value)
    return value
  }
  const rows: FoldedTreeRow[] = []
  const seen = new Set<string>()
  const visit = (session: SessionInfo, depth: number, indent: string, last: boolean, group?: string) => {
    if (seen.has(session.id)) return
    seen.add(session.id)
    rows.push({ session, depth, prefix: depth === 0 ? "" : indent + (last ? "└─ " : "├─ "), group })
    const next = depth === 0 ? "" : indent + (last ? "   " : "│  ")
    const list = children(session.id)
    let idle = group ? [] : list.filter((child) => !isBusy(child))
    const members = new Map<string, SessionInfo>()
    const collect = (item: SessionInfo) => {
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
    const latest = Math.max(...[...members.values()].map((item) => item.time.updated))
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
export function sessionTreeTitle(session: SessionInfo, depth: number) {
  const title = withTimestampedFallback(session)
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
// absent, its missing ancestors, then the family a level at a time — for each session not yet expanded, a session
// read and its paged child list, the reads of a level in parallel. It stops after expanding `limit` sessions, or when
// the dialog closes. Rows settle after loading or 400 ms; the dialog reports loading and what it could not load.
export const FAMILY_LIMIT = 200

export type FamilyLoad = { state: "loading" } | { state: "done"; failed: number; truncated: boolean }

export type FamilyStore = Pick<ReturnType<typeof useData>["session"], "get" | "list" | "root" | "sync">

export async function loadFamily(
  store: FamilyStore,
  sessionID: string,
  options: { limit?: number; alive?: () => boolean } = {},
): Promise<FamilyLoad> {
  const limit = options.limit ?? FAMILY_LIMIT
  const alive = options.alive ?? (() => true)
  // Sessions, not reads: a session whose ancestor read and family read both fail counts once.
  const failed = new Set<string>()
  const read = (id: string, children: boolean) =>
    store.sync(id, children ? { children: true } : undefined).then(
      () => true,
      () => {
        failed.add(id)
        return false
      },
    )
  if (!store.get(sessionID)) await read(sessionID, false)
  const climbed = new Set([sessionID])
  let top = store.get(sessionID)
  while (alive() && top?.parentID && !climbed.has(top.parentID)) {
    const parentID = top.parentID
    climbed.add(parentID)
    if (!store.get(parentID) && !(await read(parentID, false))) break
    top = store.get(parentID)
  }
  const expanded = new Set<string>()
  // From the root, or from the highest session that could be read when an ancestor could not. Sessions found but not
  // yet expanded stay queued, so a cut-off family is reported as one.
  const root = store.root(sessionID) ?? sessionID
  let queue = [store.get(root) ? root : (top?.id ?? sessionID)]
  while (alive() && queue.length > 0 && expanded.size < limit) {
    const batch = queue.slice(0, limit - expanded.size)
    for (const id of batch) expanded.add(id)
    const results = await Promise.all(batch.map((id) => read(id, true)))
    const parents = new Set(batch.filter((_, index) => results[index]))
    const found = store
      .list()
      .filter((session) => session.parentID !== undefined && parents.has(session.parentID) && !expanded.has(session.id))
      .map((session) => session.id)
    queue = [...queue.slice(batch.length), ...found]
  }
  return { state: "done", failed: failed.size, truncated: queue.length > 0 }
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
  createEffect(() => {
    for (const id of partners()) void data.session.sync(id).catch(() => undefined)
  })
  const partnerRows = createMemo(() =>
    partners()
      .flatMap((id) => {
        const session = data.session.get(id)
        if (!session || session.parentID) return []
        const project = projectName(data.project.get(session.projectID)) || session.projectID
        return [{ session, depth: 1, prefix: "", category: `Interlink · ${project}` }]
      })
      .toSorted(
        (a, b) =>
          a.category.localeCompare(b.category) ||
          b.session.time.updated - a.session.time.updated ||
          a.session.id.localeCompare(b.session.id),
      ),
  )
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
  const rowValue = (row: FoldedTreeRow) => (row.fold ? FOLD + row.fold.key : row.session.id)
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
    const first = value?.startsWith(FOLD) ? folds.get(value.slice(FOLD.length))?.[0] : undefined
    updateFilter((draft) => (draft.all = !draft.all))
    setUnfolded(new Set<string>())
    options()
    const fold = value && !first ? [...folds].find(([, members]) => members.includes(value))?.[0] : undefined
    const next = first ?? (fold === undefined ? undefined : FOLD + fold)
    if (next) selection?.moveTo(next)
  }
  const [settled, setSettled] = createSignal(false)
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
    const rows: (FoldedTreeRow & { category?: string })[] = [...treeRows(), ...partnerRows()]
    groups = new Map(rows.flatMap((row) => (row.group && row.session ? [[row.session.id, row.group] as const] : [])))
    folds = new Map(rows.flatMap((row) => (row.fold ? [[row.fold.key, row.fold.members] as const] : [])))
    // Dialog width less row chrome (12), stamp gap (1), short ID (13) and the widest clock stamp.
    const badgeWidth = Math.max(
      0,
      ...rows.map((row) =>
        row.session && interlink()?.counts[row.session.id]?.open
          ? stringWidth(`◷${interlink()!.counts[row.session.id]!.open}`) + 1
          : 0,
      ),
    )
    const titleWidth = Math.max(
      interlink() ? 1 : 16,
      Math.min(dialogWidth("xlarge"), dimensions().width - 2) - 12 - 1 - 13 - stampWidth() - badgeWidth,
    )
    const titles = rows.map(
      (row) => row.prefix + (row.fold ? foldTitle(row.fold) : sessionTreeTitle(row.session, row.depth)),
    )
    const key = [
      titleWidth,
      badgeWidth,
      ...rows.map((row, index) => `${rowValue(row)} ${row.fold?.last ?? ""} ${titles[index]} ${row.category ?? ""}`),
    ].join("\n")
    if (previous?.key === key) return previous.options
    const list = rows.map((row, index): DialogSelectOption<string> => {
      if (row.fold) {
        // Padded by a short ID's width so the stamp lines up with the session rows' stamps.
        const stamp =
          " ".repeat(badgeWidth) +
          treeStamp(row.fold.last) +
          " ".repeat(1 + stringWidth(formatSessionIdShort(row.fold.key)))
        return {
          title: titles[index]!,
          value: FOLD + row.fold.key,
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
              {treeStamp(data.session.get(id)?.time.updated ?? row.session.time.updated)}{" "}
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
        ...(value.truncated ? [`Load limit reached (${FAMILY_LIMIT})`] : []),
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
    const line = openTaskLine(interlink(), undefined, {
      title: (id) => data.session.get(id)?.title,
      // DialogSelect's header uses both list insets and reserves the native three-cell "esc" beside titleView.
      width: Math.max(0, Math.min(dialogWidth("xlarge"), dimensions().width - 2) - DIALOG_LIST_INSET * 2 - 3),
    })
    const tabs = <WindowViews views={views()} current={shown()} onSelect={setView} />
    if (!line || shown() !== "sessions") return tabs
    return (
      <box>
        {tabs}
        <text fg={theme.text.muted} wrapMode="none" truncate>
          {line}
        </text>
      </box>
    )
  }
  const loadNote = () => <Show when={note()}>{(value) => <text fg={theme.text.muted}>{value()}</text>}</Show>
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
    return session ? sessionTreeTitle(session, depths().get(sessionID) ?? 1) : sessionID
  }

  const treeView = () => {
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
          if (id && !id.startsWith(FOLD)) copy(id)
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
      footer={loadNote()}
      footerHints={[{ title: "view", label: "tab" }]}
      onSelect={(option) => {
        const sessionID = pressed ?? option.value
        pressed = undefined
        if (sessionID.startsWith(FOLD)) return toggle(sessionID.slice(FOLD.length))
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
          disabled: (option) => !option || option.value.startsWith(FOLD),
          onTrigger: (option) => copy(option.value),
        },
        {
          command: "session.tree.interrupt",
          title: "stop",
          disabled: (option) =>
            !option ||
            option.value.startsWith(FOLD) ||
            option.value === rootID() ||
            data.session.status(option.value) !== "running",
          onTrigger: (option) => {
            if (option.value === rootID() || data.session.status(option.value) !== "running") return
            // A failed stop is shown rather than left looking successful (CP-ocp-066 C-2).
            void client.api.session
              .interrupt({ sessionID: option.value })
              .catch((error) => toast.show({ title: "Stop failed", message: errorMessage(error), variant: "error" }))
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
