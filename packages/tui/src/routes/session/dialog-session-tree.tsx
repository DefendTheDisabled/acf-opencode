import { createMemo, onMount } from "solid-js"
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

// Sessions arrive in the store as they are created or visited; after a restart a deep family may be only partly
// loaded. Opening the tree loads it level by level (one child-list read per session, at most FAMILY_LIMIT sessions);
// rows appear as they arrive. Failures leave what is already shown.
const FAMILY_LIMIT = 200

export async function loadFamily(data: ReturnType<typeof useData>, rootID: string) {
  const seen = new Set<string>()
  const queue = [rootID]
  while (queue.length > 0 && seen.size < FAMILY_LIMIT) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const loaded = await data.session.sync(id, { children: true }).then(
      () => true,
      () => false,
    )
    if (!loaded) continue
    for (const session of data.session.list()) if (session.parentID === id) queue.push(session.id)
  }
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
        footerView: (color: RGBA) => (
          <box flexDirection="row">
            <text fg={color} wrapMode="none">
              {Locale.time(row.session.time.updated)}{" "}
            </text>
            <box
              onMouseUp={(event: { stopPropagation(): void }) => {
                event.stopPropagation()
                copy(id)
              }}
            >
              <text fg={color} wrapMode="none">
                {formatSessionIdShort(id)}
              </text>
            </box>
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

  onMount(() => {
    dialog.setSize("large")
    void loadFamily(data, rootID())
  })

  return (
    <DialogSelect
      title="Session Tree"
      options={options()}
      renderFilter={false}
      current={current.sessionID}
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
