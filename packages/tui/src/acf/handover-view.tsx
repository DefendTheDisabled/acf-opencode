import { useTheme } from "../context/theme"
import { carriedOverLine } from "./handover"

/**
 * The count-only summary of a handover unit's administrative rows (CP-ocp-097 17.4), not a body inspector. Presented
 * replacements and carriers can differ from earlier raw rows; raw JSON retains those carried bodies and their marks.
 */
export function HandoverCarried(props: { count: number }) {
  const theme = useTheme()
  return (
    <box paddingLeft={3}>
      <text fg={theme.text.muted}>{carriedOverLine(props.count)}</text>
    </box>
  )
}
