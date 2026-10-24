import { stringWidth } from "./string-width"
import { Locale } from "./locale"

// ACF CP-ocp-070 C9: v1's short session ID and breadcrumb fitting (v1 tui/src/util/session-id.ts), measured in
// display columns.

/** `ses_…` and the last `tail` characters, e.g. `ses_…1KhlESDF`; IDs without a prefix keep only the tail. */
export function formatSessionIdShort(id: string, tail = 8) {
  if (!id) return ""
  const sep = id.indexOf("_")
  const head = sep >= 0 ? id.slice(0, sep + 1) : ""
  const rest = id.slice(head.length)
  if (rest.length <= tail) return id
  return head + "…" + id.slice(-tail)
}

export const BREADCRUMB_SEPARATOR = " › "
export const BREADCRUMB_ELISION = " › … › "

export type BreadcrumbFit = {
  /** Indexes of the kept segments, in order. */
  keep: number[]
  /** True when segments between the first and the next kept one were left out. */
  elided: boolean
  /** The kept segments' text, truncated where the root and current titles alone do not fit. */
  labels: string[]
}

/**
 * Fit a root-to-current path into `width` columns. Keeps the root and the current (last) segment, drops middle
 * segments from the root side first, and only then truncates the root title and finally the current title (never
 * below `min` columns for the current one). Where even that does not fit, the current title alone, cut to `width`.
 */
export function fitBreadcrumb(labels: string[], width: number, min = 12): BreadcrumbFit {
  const count = labels.length
  const all = labels.map((_, index) => index)
  const size = (keep: number[], elided: boolean) =>
    keep.reduce((sum, index) => sum + stringWidth(labels[index] ?? ""), 0) +
    (elided
      ? stringWidth(BREADCRUMB_ELISION) + stringWidth(BREADCRUMB_SEPARATOR) * Math.max(0, keep.length - 2)
      : stringWidth(BREADCRUMB_SEPARATOR) * Math.max(0, keep.length - 1))
  const result = (keep: number[], elided: boolean): BreadcrumbFit => ({
    keep,
    elided,
    labels: keep.map((index) => labels[index] ?? ""),
  })
  if (count <= 1) {
    return {
      keep: all,
      elided: false,
      labels: labels.map((label) => Locale.truncateWidth(label, Math.max(1, width))),
    }
  }
  if (size(all, false) <= width) return result(all, false)
  // Keep the root and the last `tail` segments, fewest first dropped from the middle.
  for (let tail = count - 2; tail >= 1; tail--) {
    const keep = [0, ...all.slice(count - tail)]
    if (size(keep, true) <= width) return result(keep, true)
  }
  const keep = count === 2 ? [0, 1] : [0, count - 1]
  const elided = count > 2
  const fixed = elided ? stringWidth(BREADCRUMB_ELISION) : stringWidth(BREADCRUMB_SEPARATOR)
  const current = stringWidth(labels[count - 1] ?? "")
  const space = Math.max(0, width - fixed)
  // Truncate the root first, down to one column plus the ellipsis, then the current title, never below `min` — when
  // root and current still fit together that way.
  if (space - 2 >= Math.min(current, min)) {
    const rootWidth = Math.max(2, space - current)
    const root = Locale.truncateWidth(labels[0] ?? "", rootWidth)
    const last = Locale.truncateWidth(labels[count - 1] ?? "", Math.max(min, space - stringWidth(root)))
    return { keep, elided, labels: [root, last] }
  }
  // Narrower still: the current title alone, cut to the width.
  return {
    keep: [count - 1],
    elided: false,
    labels: [Locale.truncateWidth(labels[count - 1] ?? "", Math.max(1, width))],
  }
}
