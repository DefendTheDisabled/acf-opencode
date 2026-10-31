import { BoxRenderable, type Renderable, type ScrollBoxRenderable } from "@opentui/core"

/**
 * Scroll anchoring for a bottom-sticky transcript (the TUI analogue of CSS `overflow-anchor`).
 *
 * Unless the scroll box is following its bottom, the row at the top of the viewport keeps its screen row when content
 * above it changes height: a live subagent card, a tool output finishing, older rows mounting or an older page loading
 * no longer move the text being read. While following, nothing is held and new output keeps following.
 *
 * The anchor is the first readable row reaching below the viewport top, descending into a row that straddles the top
 * so a change inside a tall message, above its visible part, is still compensated. The rows it descended through are
 * kept too: when the innermost one is replaced or hidden, the nearest enclosing row still in place stands in for it.
 * Any scroll re-selects the anchor.
 *
 * Opentui 0.8's `ScrollBoxRenderable.anchor()` holds the innermost row: native layout sets the offset from that row's
 * new position before the frame paints, over sticky follow and within the new range. A box has one anchor, so another
 * owner's (a disclosure's) supersedes this one; `paused` keeps this helper from taking it back until `reselect()`. The
 * enclosing-row fallback runs in the box's scroll and content-size notifications, which also come before the paint.
 *
 * Re-derived from v1's helper (acf-main 59a3033282) for opentui 0.8, whose transcript route turns following off
 * itself (paging, message navigation): v1 retired at the bottom, this retires only while the scroll box is following.
 */
export function anchorScroll(scroll: ScrollBoxRenderable, options: { paused?: () => boolean } = {}) {
  // Outermost row first; offsets are from the viewport top.
  let anchor: { node: Renderable; offset: number }[] = []
  let hold: (() => void) | undefined
  let queued = false

  const following = () => scroll.stickyScroll && scroll.scrollTop >= scroll.scrollHeight - scroll.viewport.height
  const paused = () => options.paused?.() ?? false

  const drop = () => {
    anchor = []
    // A no-op once a later anchor superseded this one.
    hold?.()
    hold = undefined
  }

  const pick = () => {
    queued = false
    if (scroll.isDestroyed || paused()) return
    drop()
    // A transcript that is not laid out (before its first frame, or in a hidden tab) has no rows to read.
    if (following() || !(scroll.getComputedLayout().height > 0)) return
    const view = scroll.scrollTop
    let parent: Renderable = scroll
    let base = 0
    while (true) {
      const row = parent.getChildren().find((child) => readable(child) && base + bottom(child) > view)
      if (!row) break
      const top = base + row.getComputedLayout().top
      anchor.push({ node: row, offset: top - view })
      if (top >= view) break
      parent = row
      base = top
    }
    const inner = anchor.at(-1)
    if (inner) hold = scroll.anchor(inner.node)
  }

  // Scroll changes fire synchronously, often several per input event; one re-selection after them suffices, and the
  // layout it reads is still the one on screen.
  const refresh = () => {
    if (queued) return
    queued = true
    queueMicrotask(pick)
  }

  // The native hold ends when its row leaves the box, and a hidden row reads at its parent's top: either way the
  // enclosing row still in place puts the view back before the paint, and a fresh inner row is picked afterwards.
  const check = () => {
    if (scroll.isDestroyed || paused() || !anchor.length) return
    if (contentTop(scroll, anchor.at(-1)!.node) !== undefined) return
    const item = anchor.findLast((entry) => contentTop(scroll, entry.node) !== undefined)
    const top = item && contentTop(scroll, item.node)
    drop()
    if (item && top !== undefined) scroll.scrollTop = top - item.offset
    refresh()
  }
  const changed = () => {
    check()
    refresh()
  }

  scroll.verticalScrollBar.on("change", changed)
  scroll.content.on("resize", check)
  pick()

  return {
    reselect: pick,
    release() {
      drop()
      scroll.verticalScrollBar.off("change", changed)
      scroll.content.off("resize", check)
    },
  }
}

/** A row the reader can be reading: shown, and not a blank spacer (a box with nothing inside and no border or title
 * of its own). The transcript's leading spacer stays above history paged in, so anchoring to it would let that history
 * push the messages down; a titled separator such as Compaction is read like any other row. */
function readable(node: Renderable) {
  if (!node.visible) return false
  if (!(node instanceof BoxRenderable) || node.getChildrenCount() > 0) return true
  return Boolean(node.title || node.bottomTitle || (Array.isArray(node.border) ? node.border.length : node.border))
}

function bottom(node: Renderable) {
  const layout = node.getComputedLayout()
  return layout.top + layout.height
}

/** Offset of `node` from the top of the scroll content, or undefined when it is gone, hidden or no longer inside it.
 * The box's own children are its scrolled content; their layout is relative to it. */
function contentTop(scroll: ScrollBoxRenderable, node: Renderable) {
  let top = 0
  let current: Renderable | null = node
  while (current && current !== scroll) {
    if (current.isDestroyed || !current.visible) return
    top += current.getComputedLayout().top
    current = current.parent
  }
  if (current !== scroll) return
  return top
}
