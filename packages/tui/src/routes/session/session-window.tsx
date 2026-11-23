import { createMemo, For, untrack, type JSX } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import type { LocationRef, SessionInfo, ShellInfo } from "@opencode/client"
import { DIALOG_LIST_INSET, dialogWidth, useDialog } from "../../ui/dialog"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../../ui/dialog-select"
import { useClient } from "../../context/client"
import type { useData } from "../../context/data"
import { useSessionTerminals } from "../../context/session-terminals"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"
import { Locale } from "../../util/locale"
import { errorMessage } from "../../util/error"
import { stringWidth } from "../../util/string-width"

// ACF CP-ocp-101: the Session Tree window's Shell and Terminals views, which replace upstream's bottom panel tabs.

export type SessionWindowView = "sessions" | "shell" | "terminals"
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

/** The window's view names, each a click target; counts when above zero. */
export function WindowViews(props: {
  views: readonly { id: SessionWindowView; label: string }[]
  current: SessionWindowView
  onSelect: (view: SessionWindowView) => void
}) {
  const theme = useTheme().surface("dialog")
  return (
    <box flexDirection="row" gap={3} flexShrink={1} minWidth={0}>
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

// "Sessions" is the maintainer's name for the default view: sessions hold agents, tasks and subagents.
// The window is still the Session Tree, the name its lists carry; the view row stands in their header.
export function viewLabel(view: SessionWindowView, count: number) {
  const name = view === "sessions" ? "Sessions" : view === "shell" ? "Shell" : "Terminals"
  return count > 0 && view !== "sessions" ? `${name} ${count}` : name
}
