import { createEffect, createMemo, createSignal, Index, Show, type JSX } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import type { SessionInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useRoute } from "../../context/route"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { useClipboard } from "../../context/clipboard"
import { useToast } from "../../ui/toast"
import { Keymap } from "../../context/keymap"
import { SplitBorder } from "../../ui/border"
import { Locale } from "../../util/locale"
import { stringWidth } from "../../util/string-width"
import { contextUsage, formatContextUsage } from "../../util/session"
import { BREADCRUMB_ELISION, BREADCRUMB_SEPARATOR, fitBreadcrumb, formatSessionIdShort } from "../../util/session-id"
import { useSpeedLabel } from "../../feature-plugins/acf/speed"

// ACF CP-ocp-070 C8: the navigation header inside a subagent (session.subagents: "tree") — where you are, and moving
// from there. v1's two lines (Group 1b), with titles instead of agent names in the path.

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

/** Root title, or a subagent's title without the generated `(@agent subagent)` suffix. */
export function breadcrumbLabel(session: SessionInfo) {
  const title = withTimestampedFallback(session)
  if (!session.parentID) return title
  return title.replace(/\s*\(@[^\s()]+ subagent\)\s*$/, "").trim() || title
}

/** Root-to-current path through `parentID`, stopping at a missing parent or a cycle. */
export function sessionPath(get: (id: string) => SessionInfo | undefined, sessionID: string) {
  const path: SessionInfo[] = []
  const seen = new Set<string>()
  let current = get(sessionID)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = current.parentID ? get(current.parentID) : undefined
  }
  return path
}

/** Position among the siblings by creation time (1-based), and their count. */
export function siblingPosition(sessions: readonly SessionInfo[], session: SessionInfo) {
  if (!session.parentID) return { index: 0, total: 0 }
  const siblings = sessions
    .filter((item) => item.parentID === session.parentID)
    .toSorted((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { index: siblings.findIndex((item) => item.id === session.id) + 1, total: siblings.length }
}

/** Line 2's left part in `width` columns: drop the position, then shorten the agent; the usage stays longest. */
export function fitHeaderLeft(input: { agent: string; position?: string; usage?: string }, width: number) {
  const rest = (position: boolean) =>
    [position ? input.position : undefined, input.usage]
      .filter(Boolean)
      .map((part) => `  ${part}`)
      .join("")
  const full = [true, false]
    .map((position) => rest(position))
    .find((tail) => stringWidth(input.agent) + stringWidth(tail) <= width)
  if (full !== undefined) return { agent: input.agent, rest: full }
  const tail = rest(false)
  const room = width - stringWidth(tail)
  if (room >= 4) return { agent: Locale.truncateWidth(input.agent, room), rest: tail }
  return { agent: "", rest: Locale.truncateWidth(input.usage ?? input.agent, Math.max(1, width)) }
}

export type HeaderItem = { id: string; label: string; key?: string }

/**
 * Line 2's layout in `width` columns: drop the cost, then the Tree item, then the keys beside the labels, then the
 * navigation buttons, keeping the interrupt (its armed hint must not vanish on the first press), then everything. The
 * agent, position and usage stay.
 */
export function headerLineLayout(input: { left: string; cost?: string; items: HeaderItem[]; width: number }) {
  const text = (item: HeaderItem, keys: boolean) => (keys && item.key ? `${item.label} ${item.key}` : item.label)
  const right = (items: HeaderItem[], keys: boolean) =>
    items.length === 0
      ? 0
      : items.reduce((sum, item) => sum + stringWidth(text(item, keys)), 0) + 2 * (items.length - 1)
  const fits = (cost: boolean, items: HeaderItem[], keys: boolean) =>
    stringWidth(input.left) +
      (cost && input.cost ? stringWidth(input.cost) + 4 : 0) +
      (items.length ? 2 : 0) +
      right(items, keys) <=
    input.width
  const noTree = input.items.filter((item) => item.id !== "session.tree")
  const stop = input.items.filter((item) => item.id === "session.interrupt")
  const steps: Array<{ cost: boolean; items: HeaderItem[]; keys: boolean }> = [
    { cost: true, items: input.items, keys: true },
    { cost: false, items: input.items, keys: true },
    { cost: false, items: noTree, keys: true },
    { cost: false, items: noTree, keys: false },
    { cost: false, items: stop, keys: true },
    { cost: false, items: stop, keys: false },
  ]
  const step = steps.find((item) => fits(item.cost, item.items, item.keys)) ?? { cost: false, items: [], keys: false }
  return {
    cost: step.cost && Boolean(input.cost),
    items: step.items.map((item) => ({ ...item, text: text(item, step.keys) })),
  }
}

function HeaderButton(props: { onClick: () => void; children: JSX.Element }) {
  const theme = useTheme()
  const [hover, setHover] = createSignal(false)
  return (
    <box
      flexShrink={0}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={props.onClick}
      backgroundColor={hover() ? theme.background.raised.high : theme.background.raised.base}
    >
      {props.children}
    </box>
  )
}

export function SubagentHeader(props: {
  sessionID: string
  width?: number
  /** The interrupt has had its first press. */
  armed?: boolean
}) {
  const data = useData()
  const route = useRoute()
  const theme = useTheme()
  const clipboard = useClipboard()
  const toast = useToast()
  const keymap = Keymap.use()
  const shortcuts = Keymap.useShortcuts()
  const dimensions = useTerminalDimensions()
  // The session column's own width (a terminal pane or a vertical tab rail narrows it), less the border and padding;
  // the terminal width only when the column's is not given.
  const width = createMemo(() => Math.max(20, (props.width ?? dimensions().width - 4) - 4))

  const session = createMemo(() => data.session.get(props.sessionID))
  const speed = useSpeedLabel(() => props.sessionID)
  const path = createMemo(() => sessionPath((id) => data.session.get(id), props.sessionID))
  // A subagent opened directly (a tab restored after restart, a session-list pick) may arrive before its ancestors and
  // siblings: load the parent with its children, and any ancestor still missing at the top of the path.
  createEffect(() => {
    const parentID = session()?.parentID
    if (parentID) void data.session.sync(parentID, { children: true }).catch(() => {})
  })
  createEffect(() => {
    const top = path()[0]
    if (top?.parentID && !data.session.get(top.parentID)) void data.session.sync(top.parentID).catch(() => {})
  })
  const shortID = createMemo(() => formatSessionIdShort(props.sessionID))
  // Speed shares the breadcrumb row, never the controls' width budget. Keep FAST even at the minimum width.
  const badge = createMemo(() => {
    const value = speed()
    return value ? Locale.truncateWidth(value, Math.max(4, width() - stringWidth(shortID()) - 3)) : undefined
  })
  const crumbs = createMemo(() => {
    const items = path()
    const fit = fitBreadcrumb(
      items.map(breadcrumbLabel),
      Math.max(1, width() - stringWidth(shortID()) - 2 - (badge() ? stringWidth(badge()!) + 1 : 0)),
    )
    return fit.keep.map((index, position) => ({
      session: items[index]!,
      label: fit.labels[position] ?? "",
      separator: position === 0 ? "" : position === 1 && fit.elided ? BREADCRUMB_ELISION : BREADCRUMB_SEPARATOR,
    }))
  })

  const agent = createMemo(() => {
    const value = session()
    if (!value) return "Subagent"
    const match = withTimestampedFallback(value).match(/@(\w+) subagent/)
    const name = value.agent ?? match?.[1]
    return name ? Locale.titlecase(name) : "Subagent"
  })
  const position = createMemo(() => {
    const value = session()
    return value ? siblingPosition(data.session.list(), value) : { index: 0, total: 0 }
  })
  const usage = createMemo(() => {
    const value = session()
    if (!value) return
    const result = contextUsage(
      data.session.message.list(props.sessionID),
      data.location.model.list(value.location),
      value.revert?.messageID,
    )
    return result ? formatContextUsage(result.tokens, result.percent) : undefined
  })
  const cost = createMemo(() => {
    const value = data.session.cost(props.sessionID)
    return value > 0 ? money.format(value) : undefined
  })
  const fitted = createMemo(() =>
    fitHeaderLeft(
      {
        agent: agent(),
        position: position().total > 0 ? `(${position().index} of ${position().total})` : undefined,
        usage: usage(),
      },
      width(),
    ),
  )
  const left = createMemo(() => fitted().agent + fitted().rest)
  const layout = createMemo(() =>
    headerLineLayout({
      left: left(),
      cost: cost(),
      width: width(),
      items: [
        // The interrupt while the subagent runs or after its first press. It names its first key other than Esc and
        // Ctrl+C, which go to the parent here (Esc is upstream's default; ACF's config moves the interrupt to Ctrl+X K).
        ...(data.session.status(props.sessionID) === "running" || props.armed
          ? [
              {
                id: "session.interrupt",
                label: props.armed ? "Interrupt again" : "Interrupt",
                key: shortcuts.list("session.interrupt").find((key) => key !== "escape" && key !== "ctrl+c"),
              },
            ]
          : []),
        { id: "session.parent", label: "Parent", key: shortcuts.get("session.parent") },
        { id: "session.child.previous", label: "Prev", key: shortcuts.get("session.child.previous") },
        { id: "session.child.next", label: "Next", key: shortcuts.get("session.child.next") },
        { id: "session.tree", label: "Tree", key: shortcuts.get("session.tree") },
      ],
    }),
  )

  const copy = () =>
    void clipboard
      .write(props.sessionID)
      .then(() => toast.show({ message: "Session ID copied to clipboard!", variant: "success" }))
      .catch(() => toast.show({ message: "Failed to copy session ID", variant: "error" }))

  return (
    <box
      flexShrink={0}
      {...SplitBorder}
      border={["left"]}
      borderColor={theme.border.base}
      backgroundColor={theme.background.raised.base}
      paddingLeft={2}
      paddingRight={1}
    >
      {/* Index, not For: while a subagent works its usage, cost and sessions update many times a second, and a
          click target rebuilt between mouse-down and mouse-up loses the click. Index keeps each target in place. */}
      <box flexDirection="row" height={1}>
        <Index each={crumbs()}>
          {(crumb, index) => {
            const last = () => index === crumbs().length - 1
            return (
              <>
                <Show when={crumb().separator}>
                  <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                    {crumb().separator}
                  </text>
                </Show>
                <HeaderButton onClick={() => route.navigate({ type: "session", sessionID: crumb().session.id })}>
                  <text
                    fg={last() ? theme.text.base : theme.text.muted}
                    attributes={last() ? TextAttributes.BOLD : undefined}
                    wrapMode="none"
                  >
                    {crumb().label}
                  </text>
                </HeaderButton>
              </>
            )
          }}
        </Index>
        <Show when={badge()}>
          <text fg={theme.text.feedback.warning.base} wrapMode="none" flexShrink={0}>
            {" "}
            {badge()}
          </text>
        </Show>
        <text wrapMode="none" flexShrink={0}>
          {" "}
        </text>
        <HeaderButton onClick={copy}>
          <text fg={theme.text.muted} wrapMode="none">
            {shortID()}
          </text>
        </HeaderButton>
      </box>
      <box flexDirection="row" justifyContent="space-between" height={1}>
        <box flexDirection="row" flexShrink={0}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none">
            {fitted().agent}
          </text>
          <text fg={theme.text.muted} wrapMode="none">
            {fitted().rest}
            {layout().cost ? `  · ${cost()}` : ""}
          </text>
        </box>
        <box flexDirection="row" gap={2} flexShrink={0}>
          {/* The interrupt is its own button, outside the Index: it comes and goes as the subagent runs, and in the
              Index it would shift which command each position's button runs, even between mouse-down and mouse-up. */}
          <Show when={layout().items.find((item) => item.id === "session.interrupt")}>
            {(item) => (
              <HeaderButton onClick={() => keymap.dispatch("session.interrupt")}>
                <text
                  fg={props.armed ? theme.text.feedback.warning.base : theme.text.base}
                  wrapMode="none"
                  selectable={false}
                >
                  {item().label}
                  <span style={{ fg: theme.text.muted }}>{item().text.slice(item().label.length)}</span>
                </text>
              </HeaderButton>
            )}
          </Show>
          <Index each={layout().items.filter((item) => item.id !== "session.interrupt")}>
            {(item) => (
              <HeaderButton onClick={() => keymap.dispatch(item().id)}>
                <text
                  fg={theme.text.base}
                  wrapMode="none"
                  // A button: a click must not leave a selection, which the next Esc would clear instead of going up.
                  selectable={false}
                >
                  {item().label}
                  <span style={{ fg: theme.text.muted }}>{item().text.slice(item().label.length)}</span>
                </text>
              </HeaderButton>
            )}
          </Index>
        </box>
      </box>
    </box>
  )
}
