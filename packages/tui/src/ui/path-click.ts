/**
 * A plain click on an absolute path in transcript text shows it in the system file manager. Nothing runs until a
 * click: there is no scanning while rendering, no state and no call to the server.
 */
import { measureEditText, TextBufferRenderable, type CliRenderer, type MouseEvent, type WidthMethod } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { plainClick } from "./link"
import { pathAt, type PathFlavor, type PathHit } from "./path-at"
import { linkPaths, platform, reveal, type Outcome, type Platform, type RevealOptions } from "./reveal"
import { tableCellAt, type CellText } from "./table-cell"
import { useToast, type ToastContext } from "./toast"

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/**
 * The clicked text's drawn text and the offset of the character under the pointer: a text block's, or a Markdown table
 * cell's (ui/table-cell.ts). OpenTUI reports where each visual row starts as a display column into the drawn text, a
 * line break counting one, so wrapped rows and concealed Markdown resolve to the text the reader sees. `width` is the
 * renderer's width method, which decides how many cells a character is painted in.
 */
export function clickedText(target: unknown, x: number, y: number, width: WidthMethod = "unicode") {
  if (target instanceof TextBufferRenderable)
    return offsetAt(
      {
        info: target.lineInfo,
        text: () => target.plainText,
        // OpenTUI draws a tab as a fixed number of cells; the text buffer that knows it is not public.
        tab: () => (target as unknown as { textBuffer?: { getTabWidth?: () => number } }).textBuffer?.getTabWidth?.() ?? 2,
        row: y - target.y + target.scrollY,
        col: x - target.x + target.scrollX,
      },
      width,
    )
  const cell = tableCellAt(target, x, y)
  if (!cell) return
  // The cell comes from members private in OpenTUI 0.8.0; whatever their contents, a click must not throw.
  try {
    return offsetAt(cell, width)
  } catch {
    return
  }
}

function offsetAt(input: CellText, method: WidthMethod) {
  const info = input.info
  const row = input.row
  const col = input.col
  // Outside the drawn text nothing is read.
  if (row < 0 || row >= info.lineStartCols.length || col < 0 || col >= (info.lineWidthCols[row] ?? 0)) return
  const goal = info.lineStartCols[row]! + col
  const text = input.text()
  const tab = input.tab()
  if (typeof text !== "string" || !Number.isInteger(tab)) return
  // Find the clicked row's line in the drawn text from the rows that start one (wrap index 0). lineSources is not
  // used: Code maps it to source lines, which differ from the drawn text where concealment hides code fences.
  let first = row
  while (first > 0 && info.lineWraps[first]) first--
  let line = 0
  for (let index = 1; index <= first; index++) if (!info.lineWraps[index]) line++
  let start = 0
  for (let index = 0; index < line; index++) start = text.indexOf("\n", start) + 1
  const end = text.indexOf("\n", start)
  let at = info.lineStartCols[first]!
  // Walk graphemes from the start of that line, not the whole block, counting the cells each is painted in.
  for (const { segment, index } of segmenter.segment(text.slice(start, end < 0 ? undefined : end))) {
    const width = cells(segment, tab, method)
    if (at + width > goal) return { text, offset: start + index }
    at += width
  }
}

// Printable ASCII is one cell and a tab is the buffer's tab width; anything else is measured by OpenTUI with the
// renderer's width method, as it was painted (a soft hyphen is a cell; a zero-width space is none).
function cells(segment: string, tab: number, method: WidthMethod) {
  if (segment === "\t") return tab
  if (/^[\x20-\x7e]$/.test(segment)) return 1
  return measureEditText(segment, { widthMethod: method })
}
function flavors(where: Platform): PathFlavor[] {
  if (where === "win32") return ["win32"]
  // WSL transcripts hold both Windows and Linux paths.
  if (where === "wsl") return ["win32", "posix"]
  return ["posix"]
}

/**
 * A plain left click: no modifier, no drag, not part of a double-click, and released on the cell it was pressed on (a
 * press and release on different cells with no motion report between them still ends a fresh "cell" selection).
 */
export function singleClick(renderer: CliRenderer, event: MouseEvent) {
  if (event.button !== 0 || !plainClick(renderer, event)) return false
  const anchor = renderer.getSelection()?.anchor
  return !anchor || (anchor.x === event.x && anchor.y === event.y)
}

/**
 * The path under a single click, unless the click is on a link, which keeps its own handling. `where` is read only
 * once the click qualifies. Under WSL the nearer of a Windows and a Linux path wins.
 */
export function clickedPath(
  renderer: CliRenderer,
  event: MouseEvent,
  where: Platform | (() => Platform),
): PathHit | undefined {
  if (!singleClick(renderer, event) || renderer.getLinkAt(event.x, event.y)) return
  const clicked = clickedText(event.target, event.x, event.y, renderer.widthMethod)
  if (!clicked) return
  return flavors(typeof where === "function" ? where() : where)
    .map((flavor) => pathAt(clicked.text, clicked.offset, flavor))
    .reduce<PathHit | undefined>((best, hit) => (hit && (!best || hit.start > best.start) ? hit : best), undefined)
}

export function tell(toast: Pick<ToastContext, "show">, outcome: Outcome, certain: boolean) {
  if (outcome.type === "missing" && certain)
    toast.show({ variant: "warning", message: `Not found: ${outcome.path}`, duration: 3000 })
  if (outcome.type === "network")
    toast.show({
      variant: "warning",
      title: "Network path not opened",
      message: `Opening it would connect to that server with your sign-in: ${outcome.path}`,
    })
  if (outcome.type === "failed")
    toast.show({ variant: "error", message: `Could not show ${outcome.path} in the file manager` })
}

/**
 * Shows a Markdown link's local target in the file manager instead of handing it to the system's open handler.
 * Returns false for web and relative links. A local link reached by more than a single click is left alone.
 */
export function revealLink(
  href: string,
  toast: Pick<ToastContext, "show">,
  options: RevealOptions & { click?: { renderer: CliRenderer; event: MouseEvent } } = {},
) {
  const where = options.platform ?? platform()
  const candidates = linkPaths(href, where)
  if (!candidates) return false
  if (options.click && !singleClick(options.click.renderer, options.click.event)) return true
  void reveal(candidates, { ...options, platform: where }).then((outcome) => tell(toast, outcome, true))
  return true
}

// Some views render transcript parts without a toast provider, such as isolated component tests; a click there still
// works, without messages.
function optionalToast() {
  try {
    return useToast()
  } catch {
    return
  }
}

/** An onMouseUp handler for transcript text. It stops the event only when the click lands on a path. */
export function usePathClick(options: RevealOptions = {}) {
  const renderer = useRenderer()
  const toast = optionalToast()
  return (event: MouseEvent) => {
    const where = () => options.platform ?? platform()
    const hit = clickedPath(renderer, event, where)
    if (!hit) return
    // The click is consumed: nothing above it acts on it as well. Drags and word selection still bubble.
    event.stopPropagation()
    void reveal(hit.candidates, { ...options, platform: where() }).then(
      (outcome) => toast && tell(toast, outcome, hit.certain),
    )
  }
}
