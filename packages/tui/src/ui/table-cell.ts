/**
 * The cell of a Markdown table under a point, for path clicks. Written against OpenTUI 0.8.0, which draws a table as
 * one TextTableRenderable whose cells are separate text buffers and offers no public way to find the cell under a
 * point. This reads three members that are private there: `getCellAtLocalPosition`, `_cells` and `_layout`. A cell's
 * text is drawn at `columnOffsets[col] + 1 + cellPaddingX`, `rowOffsets[row] + 1 + cellPaddingY`
 * (TextTableRenderable.drawCellRange). If a later OpenTUI changes these members, this returns nothing, so the click
 * does nothing; it never throws. test/ui/table-cell.test.tsx fails when they change.
 */
import { TextTableRenderable, type LineInfo } from "@opentui/core"

interface Internals {
  getCellAtLocalPosition: (x: number, y: number) => { rowIdx: number; colIdx: number } | null
  _cells: ({ textBuffer: { getTabWidth(): number }; textBufferView: { lineInfo: LineInfo; getPlainText(): string } } | undefined)[][]
  _layout: { columnOffsets: number[]; rowOffsets: number[] }
}

export interface CellText {
  info: LineInfo
  text: string
  tab: number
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
    const info = cell.textBufferView.lineInfo
    const result = {
      info,
      text: cell.textBufferView.getPlainText(),
      tab: cell.textBuffer.getTabWidth(),
      row: y - target.y - (table._layout.rowOffsets[hit.rowIdx]! + 1 + target.cellPaddingY),
      col: x - target.x - (table._layout.columnOffsets[hit.colIdx]! + 1 + target.cellPaddingX),
    }
    // Anything of another shape is from an OpenTUI this was not written for.
    const valid =
      typeof result.text === "string" &&
      Number.isInteger(result.row) &&
      Number.isInteger(result.col) &&
      Number.isInteger(result.tab) &&
      [info.lineStartCols, info.lineWidthCols, info.lineWraps].every(Array.isArray)
    return valid ? result : undefined
  } catch {
    return
  }
}
