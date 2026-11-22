// ACF CP-ocp-104 §2.3: a task, return or message another session sent through Interlink. One line by default,
// `Interlink: <kind> <sender>`; it opens on click to the sender, its task and time, and the sender's text. The sender
// line opens the sender's session. Everything shown comes from the stored origin (util/interlink.ts).
import { createSignal, Show } from "solid-js"
import { useRenderer } from "@opentui/solid"
import { useRoute } from "../../context/route"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import {
  interlinkBody,
  interlinkHeading,
  interlinkModelNote,
  interlinkSender,
  interlinkTask,
  interlinkOn,
  peerHeading,
  type InterlinkInput,
  type PeerInput,
} from "../../util/interlink"
import { Locale } from "../../util/locale"
import { interlinkPeerLabel } from "../../util/interlink-sent"
import { stringWidth } from "../../util/string-width"
import { INLINE_TOOL_ICON_WIDTH, InlineToolRow } from "./message-parts"
import { use } from "./render-context"

export const INTERLINK_ICON = "⇄"

/** Both directions use the same native-ID navigation and selection guard. A title is current client data only. */
export function InterlinkSessionLink(props: { sessionID: string; label: string; prefix?: string; bounded?: boolean }) {
  const theme = useTheme()
  const renderer = useRenderer()
  const route = useRoute()
  const [over, setOver] = createSignal(false)
  return (
    <box
      flexShrink={props.bounded ? 0 : undefined}
      onMouseOver={() => setOver(true)}
      onMouseOut={() => setOver(false)}
      onMouseUp={(event) => {
        if (props.bounded) event.stopPropagation()
        if (renderer.getSelection()?.getSelectedText()) return
        route.navigate({ type: "session", sessionID: props.sessionID })
      }}
    >
      <text fg={over() ? theme.text.base : theme.text.feedback.info.base} wrapMode={props.bounded ? "none" : undefined}>
        {props.prefix}
        {props.label}
      </text>
    </box>
  )
}

/**
 * ACF: CP-ocp-113 (CP 2.16). A peer input: the same one-line row, opened to its task, time and text, with its other
 * party named as its service reported it and no link, since that session is on another service.
 */
export function PeerInterlinkRow(props: { input: PeerInput; text: string }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  const always = () => ctx.config.session?.notices === "show"
  const open = () => always() || expanded()
  const width = () => Math.max(0, ctx.width - 3 - INLINE_TOOL_ICON_WIDTH - (ctx.config.session?.scrollbar ? 3 : 0))
  const summary = () =>
    always()
      ? peerHeading(props.input)
      : open()
        ? `- ${peerHeading(props.input)}`
        : Locale.truncateWidth(`+ ${peerHeading(props.input)}`, width())
  const facts = () =>
    [interlinkTask(props.input), Locale.datetime(props.input.at)].filter((item) => item !== undefined).join(" · ")
  const body = () => interlinkBody(props.text).trimEnd()
  return (
    <box flexDirection="column">
      <InlineToolRow
        icon={INTERLINK_ICON}
        color={hover() && !always() ? theme.text.base : theme.text.muted}
        pending="Interlink"
        complete={true}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => {
          if (renderer.getSelection()?.getSelectedText()) return
          if (!always()) setExpanded((value) => !value)
        }}
      >
        {summary()}
      </InlineToolRow>
      <Show when={open()}>
        <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH} flexDirection="column">
          <text fg={theme.text.muted}>{`From ${props.input.label}, as reported by it`}</text>
          <text fg={theme.text.muted}>{facts()}</text>
          <Show when={body() !== ""}>
            <text fg={theme.text.muted}>{body()}</text>
          </Show>
        </box>
      </Show>
    </box>
  )
}

export function InterlinkRow(props: { input: InterlinkInput; text: string }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const data = useData()
  const [hover, setHover] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  // As a described notice: session.notices "show" opens every one (CP-ocp-093).
  const always = () => ctx.config.session?.notices === "show"
  const open = () => always() || expanded()
  const enabled = () => interlinkOn(data.location.config.list(data.session.get(ctx.sessionID)?.location)) === true
  const peer = (width: number) =>
    interlinkPeerLabel(
      interlinkSender(props.input.sender.identity),
      data.session.get(props.input.sender.sessionID)?.title,
      width,
    )
  const heading = () => {
    if (!enabled()) return interlinkHeading(props.input)
    const prefix = `Interlink: ${props.input.kind} from `
    return (
      prefix +
      peer(
        Math.max(
          0,
          ctx.width - 3 - INLINE_TOOL_ICON_WIDTH - (ctx.config.session?.scrollbar ? 3 : 0) - 2 - stringWidth(prefix),
        ),
      )
    )
  }
  const summary = () => {
    if (always()) return heading()
    if (open()) return `- ${heading()}`
    // One row, cut to width, as notices and generic tool rows are (`rowTextWidth`, routes/session/index.tsx: padding,
    // icon and a visible scrollbar); opening it shows everything. Keep the two widths in step.
    const scrollbar = ctx.config.session?.scrollbar ? 3 : 0
    return Locale.truncateWidth(`+ ${heading()}`, Math.max(0, ctx.width - 3 - INLINE_TOOL_ICON_WIDTH - scrollbar))
  }
  const facts = () =>
    [interlinkTask(props.input), interlinkModelNote(props.input.sender.identity), Locale.datetime(props.input.at)]
      .filter((item) => item !== undefined)
      .join(" · ")
  const body = () => interlinkBody(props.text).trimEnd()
  const selecting = () => !!renderer.getSelection()?.getSelectedText()
  // Its own row with no status; Interlink never writes `acf.userOnly` (CP-104 §6, Q-AT).
  return (
    <box flexDirection="column">
      <InlineToolRow
        icon={INTERLINK_ICON}
        color={hover() && !always() ? theme.text.base : theme.text.muted}
        pending="Interlink"
        complete={true}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => {
          if (selecting()) return
          if (!always()) setExpanded((value) => !value)
        }}
      >
        {summary()}
      </InlineToolRow>
      <Show when={open()}>
        <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH} flexDirection="column">
          <InterlinkSessionLink
            sessionID={props.input.sender.sessionID}
            prefix="From "
            label={enabled() ? peer(Math.max(0, ctx.width - 8)) : interlinkSender(props.input.sender.identity)}
          />
          <text fg={theme.text.muted}>{facts()}</text>
          <Show when={body() !== ""}>
            <text fg={theme.text.muted}>{body()}</text>
          </Show>
        </box>
      </Show>
    </box>
  )
}
