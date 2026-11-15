// ACF CP-ocp-104 §2.3: a task, return or message another session sent through Interlink. One line by default,
// `Interlink: <kind> <sender>`; it opens on click to the sender, its task and time, and the sender's text. The sender
// line opens the sender's session. Everything shown comes from the stored origin (util/interlink.ts).
import { createSignal, Show } from "solid-js"
import { useRenderer } from "@opentui/solid"
import { useRoute } from "../../context/route"
import { useTheme } from "../../context/theme"
import {
  interlinkBody,
  interlinkHeading,
  interlinkModelNote,
  interlinkSender,
  interlinkTask,
  type InterlinkInput,
} from "../../util/interlink"
import { Locale } from "../../util/locale"
import { INLINE_TOOL_ICON_WIDTH, InlineToolRow } from "./message-parts"
import { use } from "./render-context"

export const INTERLINK_ICON = "⇄"

export function InterlinkRow(props: { input: InterlinkInput; text: string }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const { navigate } = useRoute()
  const [hover, setHover] = createSignal(false)
  const [over, setOver] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  // As a described notice: session.notices "show" opens every one (CP-ocp-093).
  const always = () => ctx.config.session?.notices === "show"
  const open = () => always() || expanded()
  const heading = () => interlinkHeading(props.input)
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
          <box
            onMouseOver={() => setOver(true)}
            onMouseOut={() => setOver(false)}
            onMouseUp={() => {
              if (selecting()) return
              navigate({ type: "session", sessionID: props.input.sender.sessionID })
            }}
          >
            <text fg={over() ? theme.text.base : theme.text.feedback.info.base}>
              From {interlinkSender(props.input.sender.identity)}
            </text>
          </box>
          <text fg={theme.text.muted}>{facts()}</text>
          <Show when={body() !== ""}>
            <text fg={theme.text.muted}>{body()}</text>
          </Show>
        </box>
      </Show>
    </box>
  )
}
