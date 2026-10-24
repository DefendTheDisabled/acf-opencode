import { BoxRenderable, type Renderable, type RootRenderable, type ScrollBoxRenderable } from "@opentui/core"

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
 * Any scroll re-selects the anchor, except the helper's own corrections and the scroll box's own range update.
 *
 * Corrections land inside the layout pass, before rows take their screen positions, so no shifted frame is drawn.
 * Renderable positions are stale at that point, so every position is read from the computed layout. Two points:
 * - The root's `layout-changed` runs while the scroll range is still the old one. Correcting here matters when content
 *   above shrinks: the range update would otherwise clamp the position. A target at or past the old range end is left
 *   for the content resize.
 * - The content `resize` fires after the range update, so a correction past the old range end is not clamped. The range
 *   update can also re-engage bottom following when the position is within one row of the new end; that change happens
 *   synchronously between the two points, so it is recognised and, if content above the anchored row moved in this
 *   pass, undone here before the frame is drawn. When only content below changed, upstream's near-bottom following
 *   stands.
 *
 * Re-derived from v1's helper (acf-main 59a3033282) for opentui 0.6.8, which has no layout-node accessor and whose
 * transcript route turns following off itself (paging, message navigation): v1 retired at the bottom, this retires only
 * while the scroll box is following.
 */
export function anchorScroll(
  scroll: ScrollBoxRenderable,
  root: RootRenderable,
  options: { paused?: () => boolean } = {},
) {
  // Outermost row first; offsets are from the viewport top.
  let anchor: { node: Renderable; offset: number }[] = []
  let holding = false
  let queued = false
  // One layout pass within one synchronous turn: from the root hook until the turn's microtasks run.
  let pass: { moved: boolean; snapped: boolean } | undefined

  const following = () => scroll.stickyScroll && scroll.scrollTop >= scroll.scrollHeight - scroll.viewport.height
  const paused = () => options.paused?.() ?? false
  // The root's layout-changed fires for every pass anywhere in the app; in a pass that did not lay this transcript out
  // its computed layout reads as zero, which is no information about where its rows are.
  const laidOut = () => scroll.content.getComputedLayout().height > 0

  const pick = () => {
    queued = false
    anchor = []
    if (scroll.isDestroyed || following() || !laidOut()) return
    const view = scroll.scrollTop
    let parent: Renderable = scroll.content
    let base = 0
    while (true) {
      const row = parent.getChildren().find((child) => readable(child) && base + bottom(child) > view)
      if (!row) return
      const top = base + row.getComputedLayout().top
      anchor.push({ node: row, offset: top - view })
      if (top >= view) return
      parent = row
      base = top
    }
  }

  // Scroll changes fire synchronously, often several per input event; one re-selection after them suffices, and the
  // layout it reads is still the one on screen.
  const refresh = () => {
    if (queued) return
    queued = true
    queueMicrotask(pick)
  }
  const changed = () => {
    if (holding) return
    // Between the root hook and the content resize of one pass: the scroll box's own range update (the resize decides).
    if (pass && !paused()) {
      pass.snapped = true
      return
    }
    anchor = []
    refresh()
  }

  const target = () => {
    const index = anchor.findLastIndex((item) => contentTop(scroll, item.node) !== undefined)
    const item = anchor[index]
    const top = item && contentTop(scroll, item.node)
    if (!item || top === undefined) return
    if (index < anchor.length - 1) {
      // An inner row was replaced or hidden: hold by the enclosing row now, and pick a fresh inner row afterwards.
      anchor = anchor.slice(0, index + 1)
      refresh()
    }
    return top - item.offset
  }
  const move = (value: number) => {
    if (value === scroll.scrollTop) return
    holding = true
    scroll.scrollTop = value
    holding = false
  }

  const relayout = () => {
    if (scroll.isDestroyed) return
    const current = { moved: false, snapped: false }
    pass = current
    queueMicrotask(() => {
      if (pass !== current) return
      pass = undefined
      // A change in this pass that no resize claimed was not the range update.
      if (current.snapped) {
        anchor = []
        pick()
      }
    })
    if (!anchor.length || paused() || !laidOut()) return
    // Following: the transcript follows its end, and reaching it moves nothing when the view is already there (End at
    // the bottom), so no scroll event would otherwise retire the anchor.
    if (following()) return reselect()
    const value = target()
    if (value === undefined) return reselect()
    current.moved = value !== scroll.scrollTop
    const unchanged = scroll.content.getComputedLayout().height === scroll.scrollHeight
    if (!unchanged && value >= scroll.scrollHeight - scroll.viewport.height) return
    move(value)
  }
  const resized = () => {
    if (scroll.isDestroyed) return
    const current = pass
    const snapped = Boolean(current?.snapped)
    if (current) current.snapped = false
    if (!anchor.length || paused() || !laidOut()) return
    if (snapped && !current?.moved) return reselect()
    if (!snapped && following()) return reselect()
    const value = target()
    if (value === undefined) return reselect()
    move(value)
  }

  function reselect() {
    anchor = []
    pick()
  }

  scroll.verticalScrollBar.on("change", changed)
  scroll.content.on("resize", resized)
  root.on("layout-changed", relayout)
  pick()

  return {
    reselect,
    release() {
      anchor = []
      pass = undefined
      scroll.verticalScrollBar.off("change", changed)
      scroll.content.off("resize", resized)
      root.off("layout-changed", relayout)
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

/** Offset of `node` from the top of the scroll content, or undefined when it is gone, hidden or no longer inside it. */
function contentTop(scroll: ScrollBoxRenderable, node: Renderable) {
  let top = 0
  let current: Renderable | null = node
  while (current && current !== scroll.content) {
    if (current.isDestroyed || !current.visible) return
    top += current.getComputedLayout().top
    current = current.parent
  }
  if (current !== scroll.content) return
  return top
}
