/** @jsxImportSource @opentui/solid */
import { SnapshotNotices } from "@opencode/client/snapshot-notices"
import { Keymap } from "../context/keymap"
import type { FooterView } from "./types"
import type { RunFooterTheme } from "./theme"

export function RunSnapshotBody(props: { view: Extract<FooterView, { type: "snapshot" }>; theme: RunFooterTheme }) {
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [{ bind: "return", title: "Confirm alert", group: "Snapshot", run: () => props.view.confirm() }],
  }))
  return (
    <box width="100%" height="100%" flexDirection="column">
      <scrollbox flexGrow={1} flexShrink={1}>
        <text fg={props.theme.warning} wrapMode="word">{SnapshotNotices.acknowledge(props.view.recovered)}</text>
      </scrollbox>
      <text flexShrink={0} fg={props.theme.text} onMouseUp={() => props.view.confirm()}>enter confirm</text>
    </box>
  )
}
