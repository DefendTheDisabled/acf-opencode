/** @jsxImportSource @opentui/solid */
import { SnapshotNotices } from "@opencode/client/snapshot-notices"
import { useKeyboard } from "@opentui/solid"
import type { FooterView } from "./types"
import type { RunFooterTheme } from "./theme"

export function RunSnapshotBody(props: { view: Extract<FooterView, { type: "snapshot" }>; theme: RunFooterTheme }) {
  useKeyboard((event) => {
    if (event.name !== "return") return
    event.preventDefault()
    props.view.confirm()
  })
  return (
    <box width="100%" height="100%" flexDirection="column">
      <scrollbox flexGrow={1} flexShrink={1}>
        <text fg={props.theme.warning} wrapMode="word">
          {SnapshotNotices.acknowledge(props.view.recovered)}
        </text>
      </scrollbox>
      <text flexShrink={0} fg={props.theme.text} onMouseUp={() => props.view.confirm()}>
        enter confirm
      </text>
    </box>
  )
}
