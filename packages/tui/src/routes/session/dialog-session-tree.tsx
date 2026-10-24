import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import type { RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useDialog } from "../../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../../ui/dialog-select"
import { useRoute, useRouteData } from "../../context/route"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import { useClipboard } from "../../context/clipboard"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"
import { Locale } from "../../util/locale"
import { errorMessage } from "../../util/error"
import { formatSessionIdShort } from "../../util/session-id"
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

/** Root first, then depth-first; children newest first by creation time, ID only as a tie-break (v1's rule). */
export function sessionTreeRows(sessions: readonly SessionInfo[], rootID: string): SessionTreeRow[] {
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
      (a, b) => b.time.created - a.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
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
// the dialog closes. Rows appear as they arrive; the dialog says while it is loading and what it could not load.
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

  const copy = (sessionID: string) =>
    void clipboard
      .write(sessionID)
      .then(() => toast.show({ message: "Session ID copied to clipboard!", variant: "success" }))
      .catch(() => toast.show({ message: "Failed to copy session ID", variant: "error" }))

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
  // While subagents work, the store's sessions change many times a second. The list keeps the same option objects
  // (and array) until the tree's shape or titles change, and the time and markers read the store themselves, so rows
  // are not rebuilt under the pointer: a row rebuilt between mouse-down and mouse-up loses the click.
  let previous: { key: string; options: DialogSelectOption<string>[] } | undefined
  const options = createMemo(() => {
    const rows = sessionTreeRows(data.session.list(), rootID())
    // Dialog width less the list insets, gutter, time and short ID.
    const titleWidth = Math.max(16, Math.min(88, dimensions().width) - 34)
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
              {Locale.time(data.session.get(id)?.time.updated ?? row.session.time.updated)}{" "}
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
    dialog.setSize("large")
    void loadFamily(data.session, current.sessionID, { alive: open }).then((value) => {
      if (open()) setLoad(value)
    })
  })
  // At the root, start on the newest subagent (v1's first child), so Enter goes straight there; inside a subagent,
  // on the session on screen. The start follows the family as it loads until you move. The list's own focusing moves
  // only to that start, so a move elsewhere is yours: from then on the target is frozen (the list does not refocus a
  // changed target) and the selected row is kept by value as rows arrive (preserveSelection).
  const start = createMemo(() => {
    if (data.session.get(current.sessionID)?.parentID) return current.sessionID
    return options()[1]?.value ?? current.sessionID
  })
  const [moved, setMoved] = createSignal(false)
  const focus = createMemo<string | undefined>((previous) => (moved() && previous !== undefined ? previous : start()))
  const note = createMemo(() => {
    const value = load()
    if (value.state === "loading") return "Loading the family…"
    if (value.failed > 0) return `${value.failed} session${value.failed === 1 ? "" : "s"} could not be loaded`
    if (value.truncated) return `Stopped after ${FAMILY_LIMIT} sessions; some subagents are not shown`
    return undefined
  })

  return (
    <DialogSelect
      title="Session Tree"
      options={options()}
      renderFilter={false}
      current={current.sessionID}
      focusTarget={focus()}
      preserveSelection={moved()}
      onMove={(option) => {
        if (option.value !== start()) setMoved(true)
      }}
      footer={<Show when={note()}>{(value) => <text fg={theme.text.muted}>{value()}</text>}</Show>}
      onSelect={(option) => {
        route.navigate({ type: "session", sessionID: option.value })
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
}
