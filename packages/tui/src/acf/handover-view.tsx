import { useTheme } from "../context/theme"
import { carriedOverLine } from "./handover"

/**
 * The one line that stands for a handover unit's copies (CP-ocp-097 17.4). It is not a disclosure: the originals they
 * repeat are in the transcript above the boundary.
 */
export function HandoverCarried(props: { count: number }) {
  const theme = useTheme()
  return (
    <box paddingLeft={3}>
      <text fg={theme.text.muted}>{carriedOverLine(props.count)}</text>
    </box>
  )
}
