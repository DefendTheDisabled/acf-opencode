import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import type { RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { useBindings } from "@opentui/keymap/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { dialogWidth, useDialog } from "../../ui/dialog"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useRoute, useRouteData } from "../../context/route"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import { useClipboard } from "../../context/clipboard"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"
import { useConfig } from "../../config"
import { Locale } from "../../util/locale"
import { errorMessage } from "../../util/error"
import { formatSessionIdShort } from "../../util/session-id"
import { stringWidth } from "../../util/string-width"
import { sessionStatusGutter } from "../../component/dialog-session-list"
import { Spinner } from "../../component/spinner"
import { sessionPath } from "./header"

// ACF CP-ocp-070 C6: the Session Tree (session.subagents: "tree") — the whole family of the session on screen, for
// seeing and choosing. A re-derivation of v1's dialog (Groups 1c, 24, 25) on v2's DialogSelect.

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

/** Root first, then depth-first; newest rank first, creation and wrap-safe ID as tie-breaks. */
export function sessionTreeRows(
  sessions: readonly SessionInfo[],
  rootID: string,
  rank = (session: SessionInfo) => session.time.created,
): SessionTreeRow[] {
  const byParent = new Map<string, SessionInfo[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const list = byParent.get(session.parentID) ?? []
    list.push(session)
    byParent.set(session.parentID, list)
  }
  const root = sessions.find((session) => session.id === rootID)
  if (!root) return []
  const rows: SessionTreeRow[] = []
  const seen = new Set<string>()
  const visit = (session: SessionInfo, depth: number, indent: string, last: boolean) => {
    if (seen.has(session.id)) return
    seen.add(session.id)
    rows.push({ session, depth, prefix: depth === 0 ? "" : indent + (last ? "└─ " : "├─ ") })
    const children = (byParent.get(session.id) ?? []).toSorted(
      (a, b) => rank(b) - rank(a) || b.time.created - a.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    const next = depth === 0 ? "" : indent + (last ? "   " : "│  ")
    children.forEach((child, index) => visit(child, depth + 1, next, index === children.length - 1))
  }
  visit(root, 0, "", true)
  return rows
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

export function DialogSessionTree() {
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
  const ranks = new Map<string, number>()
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
    const family = sessionTreeRows(data.session.list(), rootID()).map((row) => row.session)
    const now = Date.now()
    rankFamily(family, ranks, (session) => (data.session.status(session.id) === "running" ? now : session.time.updated))
    const rows = sessionTreeRows(family, rootID(), (session) => ranks.get(session.id) ?? session.time.updated)
    // Dialog width less row chrome (12), stamp gap (1), short ID (13) and the widest clock stamp.
    const titleWidth = Math.max(
      16,
      Math.min(dialogWidth("xlarge"), dimensions().width - 2) - 12 - 1 - 13 - stampWidth(),
    )
    const titles = rows.map((row) => row.prefix + sessionTreeTitle(row.session, row.depth))
    const key = [titleWidth, ...rows.map((row, index) => `${row.session.id} ${titles[index]}`)].join("\n")
    if (previous?.key === key) return previous.options
    const list = rows.map((row, index): DialogSelectOption<string> => {
      const id = row.session.id
      return {
        title: titles[index]!,
        value: id,
        titleWidth,
        footerView: (color: () => RGBA) => (
          <box flexDirection="row">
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
      const family = sessionTreeRows(data.session.list(), rootID()).map((row) => row.session)
      const now = Date.now()
      rankFamily(family, ranks, (session) =>
        data.session.status(session.id) === "running" ? now : session.time.updated,
      )
      const rows = sessionTreeRows(family, rootID(), (session) => ranks.get(session.id) ?? session.time.updated)
      setSettled(true)
      setTarget(
        data.session.get(current.sessionID)?.parentID ? current.sessionID : (rows[1]?.session.id ?? current.sessionID),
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
    if (value.failed > 0) return `${value.failed} session${value.failed === 1 ? "" : "s"} could not be loaded`
    if (value.truncated) return `Stopped after ${FAMILY_LIMIT} sessions; some subagents are not shown`
    return undefined
  })

  const view = (
    <DialogSelect
      ref={(value) => {
        selection = value
      }}
      title="Session Tree"
      options={options()}
      renderFilter={false}
      current={current.sessionID}
      focusTarget={target()}
      preserveSelection={settled()}
      emptyView={settled() ? undefined : <box />}
      footer={<Show when={note()}>{(value) => <text fg={theme.text.muted}>{value()}</text>}</Show>}
      onSelect={(option) => {
        const sessionID = pressed ?? option.value
        pressed = undefined
        route.navigate({ type: "session", sessionID })
        dialog.clear()
      }}
      actions={[
        {
          command: "session.copy.id",
          title: "copy ID",
          onTrigger: (option) => copy(option.value),
        },
        {
          command: "session.tree.interrupt",
          title: "stop",
          disabled: (option) => !option || option.value === rootID() || data.session.status(option.value) !== "running",
          onTrigger: (option) => {
            if (option.value === rootID() || data.session.status(option.value) !== "running") return
            // A failed stop is shown rather than left looking successful (CP-ocp-066 C-2).
            void client.api.session
              .interrupt({ sessionID: option.value })
              .catch((error) => toast.show({ title: "Stop failed", message: errorMessage(error), variant: "error" }))
          },
        },
      ]}
    />
  )
  // A viewed-session refresh can replace a named command's handler. An inline binding keeps Copy tree-local.
  useBindings(() => ({
    mode: "modal",
    bindings: config.data.keybinds.get("session.copy.id").map((binding) => ({
      ...binding,
      cmd: () => {
        const id = selection?.selected?.value
        if (id) copy(id)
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
      {view}
    </box>
  )
}
