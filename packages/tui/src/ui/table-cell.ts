/**
 * ACF V2-90: the cell of a Markdown table under a point, for path clicks. OpenTUI 0.9.9 draws a table as
 * one TextTableRenderable whose cells are separate text buffers and offers no public way to find the cell under a
 * point. This reads three members that are private there: `getCellAtLocalPosition`, `_cells` and `_layout`. A cell's
 * view starts at `columnOffsets[col] + 1 + cellPaddingX`, `rowOffsets[row] + 1 + cellPaddingY` (drawCells).
 * The view then aligns each visual line within that column. Fail closed on an unrecognized layout or view.
 * test/ui/table-cell.test.tsx fails when they change.
 */
import { TextTableRenderable, type LineInfo } from "@opentui/core"

interface Internals {
  getCellAtLocalPosition: (x: number, y: number) => { rowIdx: number; colIdx: number } | null
  _cells: ({ textBuffer: { getTabWidth(): number }; textBufferView: { lineInfo: LineInfo; getPlainText(): string } } | undefined)[][]
  _layout: { columnOffsets: number[]; rowOffsets: number[]; columnWidths: number[] }
}

export interface CellText {
  info: LineInfo
  /** Read only once the point is known to be on the drawn text. */
  text: () => string
  tab: () => number
  /** The point's row and column in the cell's drawn text. */
  row: number
  col: number
}

export function tableCellAt(target: unknown, x: number, y: number): CellText | undefined {
  if (!(target instanceof TextTableRenderable)) return
  const table = target as unknown as Internals
  try {
    const hit = table.getCellAtLocalPosition(x - target.x, y - target.y)
    if (!hit) return
    const cell = table._cells[hit.rowIdx]?.[hit.colIdx]
    if (!cell) return
    const view = cell.textBufferView
    const buffer = cell.textBuffer
    const info = view.lineInfo
    const rowStart = table._layout.rowOffsets[hit.rowIdx]
    const colStart = table._layout.columnOffsets[hit.colIdx]
    const width = table._layout.columnWidths[hit.colIdx]
    if (rowStart === undefined || colStart === undefined || width === undefined) return
    if (![rowStart, colStart, width].every(Number.isInteger)) return
    const row = y - target.y - (rowStart + 1 + target.cellPaddingY)
    const col = x - target.x - (colStart + 1 + target.cellPaddingX)
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) return
    if (
      ![info.lineStartCols, info.lineWidthCols, info.lineWraps].every(
        (list) => Array.isArray(list) && list.every(Number.isInteger),
      )
    ) return
    const lineWidth = info.lineWidthCols[row]
    if (lineWidth === undefined) return
    const contentWidth = Math.max(1, width - 2 * target.cellPaddingX)
    if (col >= contentWidth) return
    const alignment = target.columnAlignments[hit.colIdx] ?? "left"
    if (alignment !== "left" && alignment !== "center" && alignment !== "right") return
    // OpenTUI 0.9.9's native alignmentPadCols uses the viewport width minus this visual line's own width.
    const spare = Math.max(0, contentWidth - lineWidth)
    const pad = alignment === "right" ? spare : alignment === "center" ? Math.floor(spare / 2) : 0
    return {
      info,
      text: () => view.getPlainText(),
      tab: () => buffer.getTabWidth(),
      row,
      col: col - pad,
    }
  } catch {
    return
  }
}
