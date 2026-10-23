import { createMemo, createSignal, onMount, Show } from "solid-js"
import type { RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useDialog } from "../../ui/dialog"
import { DialogSelect } from "../../ui/dialog-select"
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
// directly, the family may be only partly loaded. Opening the tree first loads missing ancestors, then the family one
// level at a time (one child-list read per session, the reads of a level in parallel, at most FAMILY_LIMIT sessions).
// Rows appear as they arrive; the dialog says while it is loading and when something could not be loaded.
export const FAMILY_LIMIT = 200

export type FamilyLoad = { state: "loading" } | { state: "done"; failed: number; truncated: boolean }

export async function loadFamily(data: ReturnType<typeof useData>, sessionID: string): Promise<FamilyLoad> {
  let failed = 0
  const climbed = new Set<string>()
  let top = data.session.get(sessionID)
  while (top?.parentID && !climbed.has(top.parentID)) {
    climbed.add(top.parentID)
    const parentID = top.parentID
    if (!data.session.get(parentID)) {
      const ok = await data.session.sync(parentID).then(
        () => true,
        () => false,
      )
      if (!ok) {
        failed++
        break
      }
    }
    top = data.session.get(parentID)
  }
  const seen = new Set<string>()
  let level = [data.session.root(sessionID) ?? sessionID]
  while (level.length > 0 && seen.size < FAMILY_LIMIT) {
    const batch = level.filter((id) => !seen.has(id)).slice(0, FAMILY_LIMIT - seen.size)
    for (const id of batch) seen.add(id)
    const results = await Promise.all(
      batch.map((id) =>
        data.session.sync(id, { children: true }).then(
          () => true,
          () => false,
        ),
      ),
    )
    failed += results.filter((ok) => !ok).length
    const parents = new Set(batch.filter((_, index) => results[index]))
    level = data.session
      .list()
      .filter((session) => session.parentID !== undefined && parents.has(session.parentID))
      .map((session) => session.id)
  }
  return { state: "done", failed, truncated: level.some((id) => !seen.has(id)) }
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

  const rootID = createMemo(() => data.session.root(current.sessionID) ?? current.sessionID)
  const options = createMemo(() =>
    sessionTreeRows(data.session.list(), rootID()).map((row) => {
      const id = row.session.id
      const attention =
        (data.session.permission.list(id)?.length ?? 0) > 0
          ? ("permission" as const)
          : (data.session.form.list(id)?.length ?? 0) > 0
            ? ("question" as const)
            : (false as const)
      const here = id === current.sessionID
      return {
        title: row.prefix + sessionTreeTitle(row.session, row.depth),
        value: id,
        // Dialog width less the list insets, gutter, time and short ID.
        titleWidth: Math.max(16, Math.min(88, dimensions().width) - 34),
        footerView: (color: () => RGBA) => (
          <box flexDirection="row">
            <text fg={color()} wrapMode="none">
              {Locale.time(row.session.time.updated)}{" "}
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
        gutter: sessionStatusGutter(
          theme,
          attention,
          !attention && data.session.status(id) === "running",
          here ? () => <text fg={theme.hue.accent[500]}>●</text> : undefined,
        ),
      }
    }),
  )

  const [load, setLoad] = createSignal<FamilyLoad>({ state: "loading" })
  onMount(() => {
    dialog.setSize("large")
    void loadFamily(data, current.sessionID).then(setLoad)
  })
  // At the root, start on the newest subagent (v1's first child), so Enter goes straight there; inside a subagent,
  // on the session on screen.
  const focus = createMemo(() => {
    if (data.session.get(current.sessionID)?.parentID) return current.sessionID
    return options()[1]?.value ?? current.sessionID
  })
  const note = createMemo(() => {
    const value = load()
    if (value.state === "loading") return "Loading the family…"
    if (value.failed > 0) return `${value.failed} session${value.failed === 1 ? "" : "s"} could not be loaded`
    if (value.truncated) return `Showing the first ${FAMILY_LIMIT} sessions`
    return undefined
  })

  return (
    <DialogSelect
      title="Session Tree"
      options={options()}
      renderFilter={false}
      current={current.sessionID}
      focusTarget={focus()}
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
