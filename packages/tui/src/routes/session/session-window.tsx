import { createMemo, createSignal, For, onCleanup, Show, untrack, type JSX } from "solid-js"
import { CliRenderEvents, TextAttributes } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import type { LocationRef, SessionInfo, ShellInfo } from "@opencode/client"
import { DIALOG_LIST_INSET, dialogWidth, useDialog } from "../../ui/dialog"
import {
  DialogSelect,
  dialogSelectContentWidth,
  type DialogSelectOption,
  type DialogSelectRef,
} from "../../ui/dialog-select"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { useRoute } from "../../context/route"
import { useSessionTerminals } from "../../context/session-terminals"
import { useTheme } from "../../context/theme"
import { useNewDesigns } from "../../config"
import { useToast } from "../../ui/toast"
import { Locale } from "../../util/locale"
import { errorMessage } from "../../util/error"
import { projectName } from "../../util/project"
import { stringWidth } from "../../util/string-width"
import {
  activityHeader,
  activityKey,
  activityLines,
  activityLoadOlder,
  activityRoom,
  createActivityFeed,
  FEED_INITIAL,
  USER_ACTIVITY_DELETED,
  USER_ACTIVITY_END,
  USER_ACTIVITY_FAILED,
  USER_ACTIVITY_LABELS_NOTE,
  USER_ACTIVITY_LOADING,
  USER_ACTIVITY_NEWER,
  USER_ACTIVITY_OFF,
  USER_ACTIVITY_READING,
} from "../../util/user-activity"

// ACF CP-ocp-101: the Session Tree window's Shell and Terminals views, which replace upstream's bottom panel tabs.
// ACF CP-ocp-125 4.5b: and its User Activity view.

export type SessionWindowView = "sessions" | "user-activity" | "shell" | "terminals"
export type FamilyShell = ShellInfo & { location: LocationRef }
type Data = Pick<ReturnType<typeof useData>, "shell">

/**
 * Ask the store for the command list of every location the family's sessions use; cached per location. `read` hears
 * whether each location's list could be read, so a window can say which commands it cannot show.
 */
export function syncFamilyShells(
  data: Data,
  sessions: readonly SessionInfo[],
  read?: (directory: string, ok: boolean) => void,
) {
  const seen = new Set<string>()
  for (const session of sessions) {
    const directory = session.location.directory
    if (seen.has(directory)) continue
    seen.add(directory)
    void data.shell.sync(session.location).then(
      () => read?.(directory, true),
      () => read?.(directory, false),
    )
  }
}

/** The family's running commands in every loaded location (upstream's `listBySession`), newest start first. */
export function familyShells(data: Data, sessionIDs: readonly string[]): FamilyShell[] {
  return sessionIDs
    .flatMap((id) => data.shell.listBySession(id))
    .filter((shell) => shell.status === "running")
    .toSorted((a, b) => b.time.started - a.time.started || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * The gap between the window's view names: three cells, or fewer when the names would not fit `width` whole
 * (CP-ocp-125: four names at 60 columns); below one cell's gap, the names give way.
 */
export function viewGap(labels: readonly string[], width: number | undefined) {
  if (width === undefined) return 3
  const names = labels.reduce((sum, label) => sum + stringWidth(label), 0)
  const gaps = Math.max(1, labels.length - 1)
  return [3, 2].find((gap) => names + gap * gaps <= width) ?? 1
}

/** The window's view names, each a click target; counts when above zero. */
export function WindowViews(props: {
  views: readonly { id: SessionWindowView; label: string }[]
  current: SessionWindowView
  onSelect: (view: SessionWindowView) => void
  /** The row's width, so the gap can narrow before a name is cut. */
  width?: number
}) {
  const theme = useTheme().surface("dialog")
  return (
    <box
      flexDirection="row"
      gap={viewGap(
        props.views.map((item) => item.label),
        props.width,
      )}
      flexShrink={1}
      minWidth={0}
    >
      <For each={props.views}>
        {(item) => (
          <text
            fg={item.id === props.current ? theme.text.base : theme.text.muted}
            attributes={item.id === props.current ? TextAttributes.BOLD : undefined}
            wrapMode="none"
            // The release also reaches the tree's own handler, which forgets a press begun on a row.
            onMouseUp={() => props.onSelect(item.id)}
          >
            {item.label}
          </text>
        )}
      </For>
    </box>
  )
}

const VIEWS_HINT = { title: "view", label: "tab" }
const LABEL_WIDTH = 28

export function ShellView(props: {
  titleView: JSX.Element
  shells: readonly FamilyShell[]
  /** The tree title of the session that started a command. */
  label: (sessionID: string) => string
  stamp: (time: number) => string
  stampWidth: number
  focus?: string
  footer?: JSX.Element
  onOpen: (shell: FamilyShell) => void
  /** The list, so the window can remember the selected command when it shows another view. */
  ref?: (value: DialogSelectRef<string>) => void
}) {
  const client = useClient()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const options = createMemo(() => {
    // Dialog width less row chrome (12), the two gaps (1 each) and the stamp, shared by the command and the session's
    // label. The command comes first: the label gives way below its 28 columns before the command has under half, and
    // goes when fewer than 8 would be left for it.
    const room = Math.min(dialogWidth("xlarge"), dimensions().width - 2) - 12 - 2 - props.stampWidth
    const fit = Math.min(LABEL_WIDTH, room - Math.max(16, Math.floor(room / 2)))
    const labelWidth = fit >= 8 ? fit : 0
    const titleWidth = Math.max(16, room - labelWidth)
    return props.shells.map((shell): DialogSelectOption<string> => {
      const label = Locale.truncateWidth(props.label(String(shell.metadata.sessionID ?? "")), labelWidth)
      const column = labelWidth ? `${label}${" ".repeat(Math.max(0, labelWidth - stringWidth(label)))} ` : ""
      return {
        title: shell.command.split("\n", 1)[0] ?? "",
        value: shell.id,
        titleWidth,
        footer: `${column}${props.stamp(shell.time.started)}`,
      }
    })
  })
  const find = (id: string) => props.shells.find((shell) => shell.id === id)
  return (
    <DialogSelect
      ref={props.ref}
      title="Session Tree"
      titleView={props.titleView}
      options={options()}
      renderFilter={false}
      focusTarget={untrack(() => props.focus)}
      // The selection follows its command, not its row: newer commands arrive above it, and Ctrl+D must stop the one
      // the user chose.
      preserveSelection
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>No running shell commands</text>
        </box>
      }
      footer={props.footer}
      footerHints={[VIEWS_HINT, { title: "output", label: "enter", side: "right" }]}
      onSelect={(option) => {
        const shell = find(option.value)
        if (shell) props.onOpen(shell)
      }}
      actions={[
        {
          // One word and one key end the selected row in every view of the window (maintainer, CP-ocp-101 §4 item 9);
          // ACF CP-ocp-122: the word is "interrupt", as in the session view.
          command: "session.tree.interrupt",
          title: "interrupt",
          side: "right",
          onTrigger: (option) => {
            const shell = find(option.value)
            if (!shell) return
            // Each command stops in its own location, as upstream's Shell tab does; a refusal is shown (CP-ocp-066 C-2).
            void client.api.shell
              .remove({ id: shell.id, location: { directory: shell.location.directory } })
              .catch((error) =>
                toast.show({ title: "Interrupt failed", message: errorMessage(error), variant: "error" }),
              )
          },
        },
      ]}
    />
  )
}

const NEW = "+new"

export function TerminalsView(props: {
  titleView: JSX.Element
  sessionID: string
  visibleTerminalID?: string
  /** Gives the keyboard back to the prompt when a terminal could not be shown. */
  restoreFocus?: () => void
}) {
  const terminals = useSessionTerminals()
  const dialog = useDialog()
  const toast = useToast()
  const entries = () => terminals.get(props.sessionID).terminals
  const options = createMemo(() => [
    ...entries().map(
      (terminal): DialogSelectOption<string> => ({
        title: terminal.foregroundProcess ?? terminal.title,
        value: terminal.id,
        footer: terminal.status === "exited" ? "exited" : undefined,
      }),
    ),
    { title: "+ New terminal", value: NEW },
  ])
  // Opens on the terminal the pane shows, else the first, else "+ New terminal"; chosen once.
  const start = untrack(() => props.visibleTerminalID ?? entries()[0]?.id ?? NEW)
  const choose = (value: string) => {
    // The chosen pane takes the keyboard; the dialog must not hand it back afterwards to what had it when the window
    // opened. The prompt would refuse it (an inactive pane's prompt is unfocusable), but a permission's rejection editor
    // would take it.
    dialog.clear({ refocus: false })
    const failed = () => {
      toast.show({ variant: "error", message: "Unable to load terminal" })
      props.restoreFocus?.()
    }
    if (value === NEW) return void terminals.newTerminal(props.sessionID).catch(failed)
    void terminals.selectTerminal(props.sessionID, value).catch(failed)
  }
  return (
    <DialogSelect
      title="Session Tree"
      titleView={props.titleView}
      options={options()}
      renderFilter={false}
      current={props.visibleTerminalID}
      focusTarget={start}
      footerHints={[VIEWS_HINT, { title: "show", label: "enter", side: "right" }]}
      onSelect={(option) => choose(option.value)}
    />
  )
}

const NEWER = "!newer"
const OLDER = "!older"
const END = "!end"
const READING = "!reading"
// Every event that can change what the log lists or how it labels it (4.5d); not enqueue or cancel, which change
// neither. A deleted session is also remembered, so its entries stop opening at once.
export const USER_ACTIVITY_TRIGGERS = [
  "session.inbox.delivered",
  "session.revert.staged",
  "session.revert.cleared",
  "session.revert.committed",
  "session.archived",
  "session.unarchived",
  "session.renamed",
  "session.moved",
  "session.agent.selected",
  "interlink.user_tasks.changed",
  "server.connected",
] as const

/**
 * CP-ocp-125 4.5b: the newest-first log of the user's typed messages and form answers across the service's sessions.
 * Its reads and event handlers live only while it is shown. Enter opens an entry's session at it, never in reply mode;
 * → and ← expand and collapse the selected entry.
 */
export function UserActivityView(props: { titleView: JSX.Element }) {
  const client = useClient()
  const data = useData()
  const route = useRoute()
  const dialog = useDialog()
  const toast = useToast()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const newDesigns = useNewDesigns()
  const [state, setState] = createSignal(FEED_INITIAL)
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [deleted, setDeleted] = createSignal<ReadonlySet<string>>(new Set())
  const [list, setList] = createSignal<DialogSelectRef<string>>()
  const feed = createActivityFeed({
    read: (request) => data.session.userActivity.read(request),
    timer: (run, ms) => {
      const id = setTimeout(run, ms)
      return () => clearTimeout(id)
    },
    changed: setState,
  })
  for (const type of USER_ACTIVITY_TRIGGERS) onCleanup(client.event.on(type, () => feed.trigger()))
  onCleanup(
    client.event.on("session.deleted", (event) => {
      setDeleted((before) => new Set([...before, event.data.sessionID]))
      feed.trigger()
    }),
  )
  onCleanup(() => feed.dispose())
  feed.start()

  const entries = createMemo(() => state().pages.flatMap((page) => page.entries))
  const width = () => dialogSelectContentWidth(Math.min(dialogWidth(dialog.size), dimensions().width))
  const view = createMemo(() => {
    const now = Date.now()
    const clipped = new Set<string>()
    const newer: DialogSelectOption<string>[] = state().stale ? [{ title: USER_ACTIVITY_NEWER, value: NEWER }] : []
    const rows = { above: newer.length }
    const shown = entries().map((entry): DialogSelectOption<string> => {
      const key = activityKey(entry)
      const result = activityLines(entry, {
        expanded: expanded().has(key),
        width: width(),
        room: activityRoom(dimensions().height, newDesigns(), rows.above),
      })
      if (result.clipped) clipped.add(key)
      rows.above += 1 + result.lines.length
      return {
        title: activityHeader(entry, projectName(data.project.get(entry.session.projectID)) || undefined, now),
        value: key,
        titleWidth: width(),
        details: result.lines,
      }
    })
    const last = state().pages.at(-1)
    const end: DialogSelectOption<string>[] = !last
      ? []
      : state().reading
        ? [{ title: USER_ACTIVITY_READING, value: READING }]
        : last.more
          ? [{ title: activityLoadOlder(last.through, now), value: OLDER }]
          : [{ title: USER_ACTIVITY_END, value: END }]
    return { options: [...newer, ...shown, ...end], clipped }
  })
  const find = (key: string) => entries().find((entry) => activityKey(entry) === key)
  const selected = () => list()?.selected?.value
  // An expanded entry is centred once laid out, so the rows it was given are on screen wherever the list had it.
  const centre = (key: string) => {
    renderer.once(CliRenderEvents.FRAME, () => {
      if (selected() === key) list()?.moveTo(key)
    })
    renderer.requestRender()
  }
  const expand = (open: boolean) => {
    const key = selected()
    if (!key || !find(key) || expanded().has(key) === open) return
    setExpanded((before) => {
      const next = new Set(before)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
    if (open) centre(key)
  }
  const choose = (key: string) => {
    if (key === NEWER) return feed.showNewest()
    if (key === OLDER) return feed.loadOlder()
    const entry = find(key)
    if (!entry) return
    if (deleted().has(entry.sessionID)) return toast.show({ message: USER_ACTIVITY_DELETED, variant: "info" })
    route.navigate({
      type: "session",
      sessionID: entry.sessionID,
      messageID: entry.messageID,
      ...(entry.kind === "form" ? { partID: entry.callID } : {}),
    })
    dialog.clear()
  }
  const muted = (text: string) => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={theme.text.muted}>{text}</text>
    </box>
  )
  // The note on current labels and a failed reread go under the view names, not in the footer: there, at 60 columns,
  // they would squeeze the key hints.
  const titleView = (
    <box>
      {props.titleView}
      <Show when={state().pages.length > 0}>
        <text fg={theme.text.muted} wrapMode="word">
          {USER_ACTIVITY_LABELS_NOTE}
        </text>
        <Show when={state().failed}>
          <text fg={theme.text.muted}>{USER_ACTIVITY_FAILED}</text>
        </Show>
      </Show>
    </box>
  )
  return (
    <DialogSelect
      ref={setList}
      title="Session Tree"
      titleView={titleView}
      options={view().options}
      renderFilter={false}
      // The selection follows its entry as pages are reread and newer entries arrive above it.
      preserveSelection
      emptyView={
        state().status === "disabled"
          ? muted(USER_ACTIVITY_OFF)
          : state().failed
            ? muted(USER_ACTIVITY_FAILED)
            : state().status === "loading" || state().reading
              ? muted(USER_ACTIVITY_LOADING)
              : undefined
      }
      footerHints={[
        VIEWS_HINT,
        {
          title: (() => {
            const key = selected()
            return key && view().clipped.has(key) ? "the rest" : "open"
          })(),
          label: "enter",
          side: "right",
        },
        { title: "expand", label: "→", side: "right" },
      ]}
      onMove={(option) => {
        // Scrolling onto the end row reads on only when the last action, counted from its latest restart, or the last
        // refresh that installed found entries (`added`).
        if (option.value === OLDER && state().added) feed.loadOlder()
      }}
      onSelect={(option) => choose(option.value)}
      bindings={[
        { bind: "right", title: "Expand the entry", group: "Dialog", run: () => expand(true) },
        { bind: "left", title: "Collapse the entry", group: "Dialog", run: () => expand(false) },
      ]}
    />
  )
}

// "Sessions" is the maintainer's name for the default view: sessions hold agents, tasks and subagents.
// The window is still the Session Tree, the name its lists carry; the view row stands in their header.
export function viewLabel(view: SessionWindowView, count: number) {
  const name =
    view === "sessions"
      ? "Sessions"
      : view === "user-activity"
        ? "User Activity"
        : view === "shell"
          ? "Shell"
          : "Terminals"
  return count > 0 && (view === "shell" || view === "terminals") ? `${name} ${count}` : name
}
