import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import { CodeRenderable, MarkdownRenderable, SyntaxStyle, TextTableRenderable, type Renderable } from "@opentui/core"
import { createTestRenderer, ManualClock, setRendererCapabilities } from "@opentui/core/testing"
import { clickedPath, clickedText } from "../../src/ui/path-click"
import { reveal } from "../../src/ui/reveal"
import { tableCellAt } from "../../src/ui/table-cell"
import { fakeFiles, fixturePath } from "../fixture/fake-files"

// A path this test controls, so what is drawn does not depend on the temp folder. A folder name starts with "_" on
// purpose: outside code formatting, a table cell reads "\_" as an escape.
const spaced = fixturePath("table", "_under", "my notes", "x y.txt")
const fake = fakeFiles({ files: [spaced] })
afterAll(() => fake[Symbol.dispose]())

const alpha = "C:\\work\\notes\\alpha.txt"
const beta = "C:\\work\\notes\\a very long folder name here\\beta.txt"
const table = [
  "Intro",
  "",
  "| Name | Path |",
  "| --- | --- |",
  `| alpha | \`${alpha}\` |`,
  `| beta wrapped | ${beta} |`,
  "| link | [C:\\Windows\\win.ini](https://example.com/doc) |",
  "| tab | a\tC:\\work\\notes\\gamma.txt |",
  "",
  "Done",
].join("\n")

// One Markdown or reasoning block drawn on its own, clicked through the real renderer.
async function draw(
  content: string,
  options: {
    kind?: "markdown" | "code"
    width?: number
    padding?: { x: number; y: number }
    platform?: "win32" | "linux"
    /** The terminal's width method; set before anything is drawn, as a terminal reports it at startup. */
    widthMethod?: "wcwidth"
  } = {},
) {
  const width = options.width ?? 50
  const clock = new ManualClock()
  const app = await createTestRenderer({ width, height: 24, clock })
  if (options.widthMethod) setRendererCapabilities(app.renderer, { unicode: options.widthMethod })
  const style = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, app.renderer.nativeScene)
  const node =
    options.kind === "code"
      ? new CodeRenderable(app.renderer, { content, width, syntaxStyle: style, filetype: "markdown", conceal: true })
      : new MarkdownRenderable(app.renderer, {
          content,
          width,
          syntaxStyle: style,
          conceal: true,
          tableOptions: {
            style: "grid",
            cellPaddingX: options.padding?.x ?? 1,
            cellPaddingY: options.padding?.y ?? 0,
          },
        })
  const hits: (string[] | undefined)[] = []
  node.onMouseUp = (event) => hits.push(clickedPath(app.renderer, event, options.platform ?? "win32")?.candidates)
  app.renderer.root.add(node)
  for (let i = 0; i < 60 && !app.captureCharFrame().includes("Done"); i++) {
    await app.renderOnce()
    await Bun.sleep(10)
  }
  for (let i = 0; i < 10; i++) await app.renderOnce()
  const rows = app.captureCharFrame().split("\n")
  const find = (needle: string) => {
    const y = rows.findIndex((row) => row.includes(needle))
    if (y < 0) throw new Error(`not on screen: ${needle}\n${rows.join("\n")}`)
    return [rows[y]!.indexOf(needle), y] as const
  }
  // Each click is a separate click, not part of a double-click.
  const click = async (x: number, y: number) => {
    hits.length = 0
    clock.setTime(clock.now() + 1000)
    await app.mockMouse.click(x, y)
    return hits[0]
  }
  const grid = node.getChildren().find((child: Renderable) => child instanceof TextTableRenderable) as
    | TextTableRenderable
    | undefined
  return {
    app,
    rows,
    find,
    click,
    grid,
    [Symbol.dispose]: () => {
      app.renderer.destroy()
      style.destroy()
    },
  }
}

test("ACF: OpenTUI table internals used for path clicks still match drawn cells", async () => {
  using view = await draw(table)
  const grid = view.grid!
  expect(grid).toBeInstanceOf(TextTableRenderable)
  const internals = grid as unknown as Record<string, any>
  expect(typeof internals.getCellAtLocalPosition).toBe("function")
  expect(Array.isArray(internals._cells)).toBe(true)
  expect(Array.isArray(internals._layout?.columnOffsets)).toBe(true)
  expect(Array.isArray(internals._layout?.columnWidths)).toBe(true)
  expect(Array.isArray(internals._layout?.rowOffsets)).toBe(true)
  const cell = internals._cells[0][0]
  expect(typeof cell.textBufferView.getPlainText).toBe("function")
  expect(Array.isArray(cell.textBufferView.lineInfo.lineStartCols)).toBe(true)
  expect(typeof cell.textBuffer.getTabWidth).toBe("function")
  expect(typeof grid.cellPaddingX).toBe("number")
  // Every cell of the drawn table maps to the character drawn there, and border cells map to nothing. A change in
  // how OpenTUI places cell text (the +1 for the border, the padding) fails here.
  let mapped = 0
  for (let y = grid.y; y < grid.y + grid.height; y++)
    for (let x = grid.x; x < grid.x + grid.width; x++) {
      const drawn = view.rows[y]![x]!
      const hit = clickedText(grid, x, y)
      const border = /[│─┌┐└┘├┤┬┴┼]/.test(drawn)
      if (border) expect(hit).toBeUndefined()
      // Every other painted character of this all-ASCII table maps; only spaces (padding, past a cell's text) may not.
      if (!border && drawn !== " ") expect(hit).toBeDefined()
      if (!hit) continue
      // A tab is drawn as spaces.
      expect(hit.text[hit.offset] === "\t" ? " " : hit.text[hit.offset]).toBe(drawn)
      mapped++
    }
  expect(mapped).toBeGreaterThan(80)
})

test("missing internals make a table click do nothing, never throw", async () => {
  using view = await draw(table)
  const grid = view.grid! as unknown as Record<string, unknown>
  // The first character of the path: the cell's column 0.
  const [x, y] = view.find(alpha)
  expect(tableCellAt(grid, x, y)).toBeDefined()
  for (const [key, value] of [
    ["getCellAtLocalPosition", undefined],
    ["getCellAtLocalPosition", () => ({ rowIdx: 99, colIdx: 0 })],
    ["getCellAtLocalPosition", () => {
      throw new Error("changed")
    }],
    ["_cells", undefined],
    ["_layout", { columnOffsets: "x" }],
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: {}, getPlainText: () => "x" }, textBuffer: { getTabWidth: () => 2 } })))],
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: { lineStartCols: [0], lineWidthCols: [99], lineWraps: [0] }, getPlainText: () => undefined }, textBuffer: { getTabWidth: () => 2 } })))],
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: { lineStartCols: [0n], lineWidthCols: [99], lineWraps: [0] }, getPlainText: () => "x" }, textBuffer: { getTabWidth: () => 2 } })))],
    // Strings would not throw but would point the click at other text.
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: { lineStartCols: ["1"], lineWidthCols: [99], lineWraps: [0] }, getPlainText: () => "C:\\x.txt" }, textBuffer: { getTabWidth: () => 2 } })))],
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: { lineStartCols: [0], lineWidthCols: [99], lineWraps: [0] }, getPlainText: () => "a\tC:\\x.txt" }, textBuffer: { getTabWidth: () => "2" } })))],
    ["_cells", (grid._cells as unknown[][]).map((row) => row.map(() => ({ textBufferView: { lineInfo: { lineStartCols: [0], lineWidthCols: [99], lineWraps: [0] }, getPlainText: () => "C:\\x.txt" }, textBuffer: { getTabWidth: () => { throw new Error("changed") } } })))],
  ] as const) {
    const saved = grid[key]
    grid[key] = value
    expect(() => tableCellAt(grid, x, y)).not.toThrow()
    expect(() => clickedText(grid, x, y)).not.toThrow()
    expect(clickedText(grid, x, y)).toBeUndefined()
    grid[key] = saved
  }
  expect(tableCellAt({}, x, y)).toBeUndefined()
  // Only a TextTableRenderable is read this way, not anything that happens to have the same members.
  const lookalike = {
    x: grid.x,
    y: grid.y,
    cellPaddingX: grid.cellPaddingX,
    cellPaddingY: grid.cellPaddingY,
    getCellAtLocalPosition: (grid.getCellAtLocalPosition as Function).bind(grid),
    _cells: grid._cells,
    _layout: grid._layout,
  }
  expect(tableCellAt(lookalike, x, y)).toBeUndefined()
})

test("a path in a table cell is clicked; a word in the same table, a border and a padding cell are not", async () => {
  using view = await draw(table)
  // The first character of the path.
  const [ax, ay] = view.find(alpha)
  expect((await view.click(ax, ay))?.at(-1)).toBe(alpha)
  expect((await view.click(ax + alpha.length - 1, ay))?.at(-1)).toBe(alpha)
  expect(await view.click(...view.find("alpha "))).toBeUndefined()
  expect(await view.click(...view.find("Name"))).toBeUndefined()
  // The column separator just before the path, the padding cell before it, and the row border above it.
  expect(await view.click(ax - 2, ay)).toBeUndefined()
  expect(await view.click(ax - 1, ay)).toBeUndefined()
  expect(await view.click(ax, ay - 1)).toBeUndefined()
  // Past the end of the cell's text, in the same cell.
  expect(await view.click(ax + alpha.length, ay)).toBeUndefined()
})

test("a wrapped cell resolves the path on its second visual row", async () => {
  using view = await draw(table)
  const [x, y] = view.find("beta.txt")
  expect(view.rows[y]).not.toContain("C:\\work")
  expect(await view.click(x, y)).toContain(beta)
  const [hx, hy] = view.find("C:\\work\\notes\\a very")
  expect(await view.click(hx + 3, hy)).toContain(beta)
})

test("cells with padding on both axes", async () => {
  using view = await draw(table, { padding: { x: 2, y: 1 } })
  const [x, y] = view.find(alpha)
  expect((await view.click(x, y))?.at(-1)).toBe(alpha)
  expect(await view.click(x - 1, y)).toBeUndefined() // padding
  expect(await view.click(x, y - 1)).toBeUndefined() // padding row
})

test("a quoted path with spaces in a cell's code span is read exactly and found", async () => {
  const where = process.platform === "win32" ? "win32" : "linux"
  // Backticks keep every character as written, the backslash before "_under" included.
  using view = await draw(`| File |\n| --- |\n| \`"${spaced}"\` |\n\nDone`, { width: 160, platform: where })
  const [x, y] = view.find("x y.txt")
  expect(view.rows[y - 1]! + view.rows[y]!).toContain(`${path.sep}_under`)
  const candidates = await view.click(x, y)
  expect(candidates).toEqual([spaced])
  expect(await reveal(candidates!, { platform: where, run: async () => true })).toEqual({ type: "shown", path: spaced })
})

test("a character OpenTUI paints in a cell that Bun's width counts as none still takes its cell", async () => {
  // A soft hyphen is painted in a cell. Counting it as none would put each click one character to the right.
  const content = `| Note |\n| --- |\n| soft\u00ADhyphen ${alpha} |\n\nDone`
  for (const kind of ["markdown", "code"] as const) {
    using view = await draw(content, { kind, width: 80 })
    const [x0, y] = view.find("soft")
    const start = x0 + "soft".length + 1 + "hyphen ".length
    expect(view.rows[y]![start]).toBe("C")
    expect(await view.click(start - 1, y)).toBeUndefined()
    expect((await view.click(start, y))?.at(-1)).toBe(alpha)
    expect((await view.click(start + alpha.length - 1, y))?.at(-1)).toBe(alpha)
  }
})

test("a click outside a cell's text reads none of it", async () => {
  using view = await draw(table)
  const internals = view.grid! as unknown as { _cells: { textBufferView: { getPlainText(): string } }[][] }
  const views = internals._cells.flat().map((cell) => cell.textBufferView)
  const reads = { count: 0 }
  for (const item of views) {
    const original = item.getPlainText.bind(item)
    item.getPlainText = () => (reads.count++, original())
  }
  const [x, y] = view.find(alpha)
  await view.click(x - 1, y)
  await view.click(x + alpha.length, y)
  expect(reads.count).toBe(0)
  await view.click(x, y)
  expect(reads.count).toBe(1)
})

test("a link in a cell keeps its link handling", async () => {
  using view = await draw(table)
  const [x, y] = view.find("win.ini")
  expect(view.app.renderer.getLinkAt(x, y)).toBe("https://example.com/doc")
  expect(await view.click(x, y)).toBeUndefined()
})

test("a table in reasoning text, drawn as text, is clicked as text", async () => {
  using view = await draw(table, { kind: "code" })
  const [x, y] = view.find("alpha.txt")
  expect((await view.click(x, y))?.at(-1)).toBe(alpha)
  expect(await view.click(...view.find("alpha "))).toBeUndefined()
})

test("on a terminal that measures with wcwidth, clicks follow the cells it paints", async () => {
  // A family emoji is two cells under "unicode" and more under "wcwidth".
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"
  using view = await draw(`| Who |\n| --- |\n| ${family} ${alpha} |\n\nDone`, { width: 80, widthMethod: "wcwidth" })
  expect(view.app.renderer.widthMethod).toBe("wcwidth")
  const [, y] = view.find("alpha.txt")
  const cells = (view.grid as unknown as { _cells: { textBufferView: { lineInfo: { lineWidthCols: number[] } } }[][] })
    ._cells[1]![0]!.textBufferView.lineInfo.lineWidthCols[0]!
  expect(cells).toBeGreaterThan(alpha.length + 3) // the emoji takes more than two cells
  const left = view.grid!.x + 2 // border and padding
  const at = left + cells - alpha.length
  expect(await view.click(at - 1, y)).toBeUndefined()
  expect((await view.click(at, y))?.at(-1)).toBe(alpha)
  expect((await view.click(at + alpha.length - 1, y))?.at(-1)).toBe(alpha)
})

test("ACF: centered and right-aligned cells map only the drawn path, not alignment space", async () => {
  const right = "C:\\work\\notes\\right.txt"
  using view = await draw(
    `| A wider header for the center column | A wider header for the right column |\n` +
      `| :---: | ---: |\n| \`${alpha}\` | \`${right}\` |\n\nDone`,
    { width: 100 },
  )
  expect(view.grid?.columnAlignments).toEqual(["center", "right"])
  for (const file of [alpha, right]) {
    const [x, y] = view.find(file)
    expect(view.rows[y]![x - 2]).toBe(" ") // Alignment space, not just the fixed one-cell padding.
    expect(await view.click(x - 2, y)).toBeUndefined()
    expect(await view.click(x - 1, y)).toBeUndefined()
    expect((await view.click(x, y))?.at(-1)).toBe(file)
    expect((await view.click(x + file.length - 1, y))?.at(-1)).toBe(file)
    expect(await view.click(x + file.length, y)).toBeUndefined()
  }
})
