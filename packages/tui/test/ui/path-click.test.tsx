/** @jsxImportSource @opentui/solid */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import { CodeRenderable, SyntaxStyle, TextRenderable } from "@opentui/core"
import { createTestRenderer, ManualClock, MouseButtons, type MouseButton } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup } from "solid-js"
import { pathAt } from "../../src/ui/path-at"
import { clickedPath, revealLink, tell } from "../../src/ui/path-click"
import { linkPaths, planReveal, reveal, type Platform, type Reveal } from "../../src/ui/reveal"
import { windowsPathMarkdown } from "../../src/ui/windows-path-markdown"
import { fakeFiles, fixturePath } from "../fixture/fake-files"

const where = process.platform === "win32" ? "win32" : "linux"
// Paths this test controls, so what is drawn does not depend on the temp folder. The "_" distinguishes the exact
// Windows path from the ordinary Markdown escape that the new renderer consumes before the click handler runs.
const root = fixturePath("click")
const deep = path.join(root, "_click paths", "deep")
const spaced = path.join(deep, "report final.md")
const plain = path.join(root, "notes.txt")
const fake = fakeFiles({ files: [spaced, plain], folders: [deep] })
afterAll(() => fake[Symbol.dispose]())

const shown = async (candidates: string[] | undefined) => {
  if (!candidates) return
  const outcome = await reveal(candidates, { platform: where, run: async () => true })
  return outcome.type === "shown" ? outcome.path : outcome.type
}

// Markdown lays out its blocks asynchronously, so wait until every `ready` text is on screen.
async function mount(
  content: string,
  width: number,
  height = 60,
  ready = ["Saved", "Linked", `tab ${plain.slice(0, 3)}`],
  options: { platform?: Platform; streaming?: boolean; conceal?: boolean } = {},
) {
  const hits: (string[] | undefined)[] = []
  let box: any
  function Transcript() {
    const renderer = useRenderer()
    const syntaxStyle = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
    onCleanup(() => syntaxStyle.destroy())
    return (
      <scrollbox ref={box} height={height}>
        <box paddingLeft={3}>
          <markdown
            syntaxStyle={syntaxStyle}
            content={options.conceal === false ? content : windowsPathMarkdown(content, options.streaming)}
            streaming={options.streaming}
            conceal={options.conceal !== false}
            onMouseUp={(event) => hits.push(clickedPath(renderer, event, options.platform ?? where)?.candidates)}
          />
        </box>
      </scrollbox>
    )
  }
  const clock = new ManualClock()
  const app = await testRender(() => <Transcript />, { width, height, clock })
  for (let i = 0; i < 200 && !ready.every((text) => app.captureCharFrame().includes(text)); i++) {
    await app.renderOnce()
    await Bun.sleep(10)
  }
  for (let i = 0; i < 20; i++) await app.renderOnce()
  const rows = () => app.captureCharFrame().split("\n")
  const cell = (needle: string, nth = 0) => {
    const lines = rows()
    let seen = 0
    for (let y = 0; y < lines.length; y++) {
      const x = lines[y]!.indexOf(needle)
      if (x >= 0 && seen++ === nth) return [x, y] as const
    }
    throw new Error(`not on screen: ${needle}\n${lines.join("\n")}`)
  }
  // Each click is a separate click, not part of a double-click, unless `now` is set.
  const clickAt = async (
    x: number,
    y: number,
    options?: Parameters<typeof app.mockMouse.click>[3],
    now = false,
    button: MouseButton = MouseButtons.LEFT,
  ) => {
    hits.length = 0
    if (!now) clock.setTime(clock.now() + 1000)
    await app.mockMouse.click(x, y, button, options)
    return hits[0]
  }
  const click = (needle: string, nth = 0, options?: Parameters<typeof app.mockMouse.click>[3]) => {
    const [x, y] = cell(needle, nth)
    return clickAt(x, y, options)
  }
  return { app, rows, cell, click, clickAt, box: () => box, [Symbol.dispose]: () => app.renderer.destroy() }
}

const content = [
  `Saved \`${spaced}\` and **${plain}**.`,
  "",
  `Folder: ${deep}. Missing: ${path.join(root, "gone.txt")}.`,
  "",
  "Not paths: \\\\d+ regex, ratio 3:4/5, https://example.com/C:/x and/or /compact.",
  "",
  `Linked: [${plain}](https://example.com/doc) stays a link.`,
  "",
  "```",
  `line two ${plain}`,
  `\ttab ${plain}`,
  "```",
].join("\n")

test("clicks resolve the path the reader sees, on any wrapped row", async () => {
  using view = await mount(content, 40)
  // Where a path is drawn after `before`: the first character of every row it is on. The rows are found from the
  // frame, since where a path wraps depends on the fixture root's length.
  const drawn = (before: string, text: string) => {
    const rows = view.rows()
    const starts: (readonly [number, number])[] = []
    let rest = text
    for (let y = rows.findIndex((row) => row.includes(before)), x = rows[y]!.indexOf(before) + before.length; rest && y < rows.length; y++, x = 3) {
      const piece = rows[y]!.slice(x).trimEnd()
      if (!piece || !rest.startsWith(piece.slice(0, rest.length))) break
      starts.push([x, y])
      // Word wrap drops the space at a break.
      rest = rest.slice(piece.length).replace(/^ /, "")
    }
    expect(rest).toBe("")
    return starts
  }
  // The spaced path wraps; a click on every row it is drawn on resolves it, and its existence picks the right reading.
  const starts = drawn("Saved ", spaced)
  expect(starts.length).toBeGreaterThan(1)
  for (const [x, y] of starts) expect(await shown(await view.clickAt(x, y))).toBe(spaced)
  expect(await shown(await view.click("notes.txt"))).toBe(plain)
  // The word before a path is prose; the path after it opens the folder.
  expect(await view.click("Folder")).toBeUndefined()
  const [fx, fy] = view.cell("Folder: ")
  expect(await reveal((await view.clickAt(fx + 9, fy))!, { platform: where, run: async () => true })).toEqual({
    type: "shown",
    path: deep,
  })
  // A path that does not exist, on whichever rows it is drawn: a shorter root can wrap it mid-name. Each click reads
  // the whole path first, not the part on its row.
  const gone = path.join(root, "gone.txt")
  for (const [x, y] of drawn("Missing: ", gone)) {
    const candidates = await view.clickAt(x, y)
    expect(candidates?.[0]).toBe(gone)
    expect(await shown(candidates)).toBe("missing")
  }
  // Code block lines, including one indented with a tab.
  expect(await shown(await view.click("notes.txt", 2))).toBe(plain)
  expect(await shown(await view.click("notes.txt", 3))).toBe(plain)
  // The last character after a tab: a tab miscounted by a column would land past the path.
  const [tx, ty] = view.cell("notes.txt", 3)
  expect(await shown(await view.clickAt(tx + "notes.tx".length, ty))).toBe(plain)
})

test("look-alikes, links, modified clicks and drags do nothing", async () => {
  using view = await mount(content, 100)
  expect(await view.click("notes.txt", 1)).toBeUndefined() // a link whose label is a path: the link handler owns it
  expect(await view.click("C:/x")).toBeUndefined()
  expect(await view.click("3:4/5")).toBeUndefined()
  // ACF: check the visible regex, not the doubled backslash the old Markdown renderer happened to show.
  expect(await view.click("\\d+")).toBeUndefined()
  expect(await view.click("ratio")).toBeUndefined()
  expect(await view.click("and/or")).toBeUndefined()
  expect(await view.click("notes.txt", 0, { modifiers: { ctrl: true } })).toBeUndefined()
  expect(await view.click("notes.txt", 0, { modifiers: { shift: true } })).toBeUndefined()
  expect(await view.click("notes.txt", 0, { modifiers: { alt: true } })).toBeUndefined()
  const [x, y] = view.cell("notes.txt")
  await view.app.mockMouse.drag(x, y, x + 5, y)
  expect(await view.click("notes.txt")).toContain(plain) // a plain click still works afterwards
  // A double-click: its first click shows the path, as a link opens on it, and its second selects a word.
  expect(await view.clickAt(x, y)).toContain(plain)
  expect(await view.clickAt(x, y, undefined, true)).toBeUndefined()
  // Right and middle buttons are not path clicks.
  expect(await view.clickAt(x + 1, y, undefined, false, MouseButtons.RIGHT)).toBeUndefined()
  expect(await view.clickAt(x + 2, y, undefined, false, MouseButtons.MIDDLE)).toBeUndefined()
})

test("clicks map correctly after the transcript scrolls", async () => {
  // Paths that need not exist, of a fixed length, so how far the transcript scrolls does not depend on the temp folder.
  const sample = (i: number) => (where === "win32" ? `C:\\runs\\run-${i}\\result-${i}.json` : `/runs/run-${i}/result-${i}.json`)
  const lines = Array.from({ length: 400 }, (_, i) => `row ${i} wrote ${sample(i)} ok`)
  using view = await mount("Intro.\n\n```\n" + lines.join("\n") + "\n```", 60, 20, ["row 5 "])
  view.box().scrollTo(500)
  for (let i = 0; i < 10; i++) await view.app.renderOnce()
  const rows = view.rows()
  const y = rows.findIndex((row) => /row \d+ wrote/.test(row))
  const n = Number(rows[y]!.match(/row (\d+)/)![1])
  expect(n).toBeGreaterThan(200) // really scrolled
  expect((await view.clickAt(rows[y]!.indexOf("wrote") + 7, y))?.at(-1)).toBe(sample(n))
})

test("outcomes the reader needs to know about show a toast", () => {
  const shownToasts: { variant: string; message: string; title?: string }[] = []
  const toast = { show: (options: { variant: string; message: string; title?: string }) => void shownToasts.push(options) }
  tell(toast, { type: "shown", path: plain }, true)
  tell(toast, { type: "missing", path: plain }, false) // likely prose after a path: stay quiet
  expect(shownToasts).toEqual([])
  tell(toast, { type: "missing", path: plain }, true)
  tell(toast, { type: "network", path: "\\\\nas\\x" }, false)
  tell(toast, { type: "failed", path: plain }, false)
  expect(shownToasts.map((item) => item.variant)).toEqual(["warning", "warning", "error"])
  expect(shownToasts[0]!.message).toBe(`Not found: ${plain}`)
  expect(shownToasts[1]!.title).toBe("Network path not opened")
  expect(shownToasts[1]!.message).toContain("connect to that server with your sign-in")
})

test("local Markdown links are revealed, never opened; web links are left to the browser", async () => {
  const plans: Reveal[] = []
  const toasts: string[] = []
  const toast = { show: (options: { message: string }) => void toasts.push(options.message) }
  const options = { platform: where, run: async (plan: Reveal) => (plans.push(plan), true) } as const
  const href = where === "win32" ? `file:///${plain.replaceAll("\\", "/")}` : `file://${plain}`
  expect(revealLink(href, toast, options)).toBe(true)
  expect(revealLink(plain, toast, options)).toBe(true)
  expect(revealLink("https://example.com/a", toast, options)).toBe(false)
  expect(revealLink("docs/a.md", toast, options)).toBe(false)
  expect(revealLink(path.join(root, "gone.md"), toast, options)).toBe(true)
  expect(revealLink("file://nas/share/a.md", toast, { ...options, platform: "win32" })).toBe(true)
  for (let i = 0; i < 100 && (toasts.length < 2 || plans.length < 2); i++) await Bun.sleep(10)
  expect(plans).toEqual([planReveal(plain, where)!, planReveal(plain, where)!])
  expect(toasts.toSorted()).toEqual([`Not found: ${path.join(root, "gone.md")}`, expect.stringContaining("\\\\nas\\share\\a.md")])
})

// One text renderable drawn on its own, clicked through the real renderer.
async function single(kind: "text" | "code", content: string, platform: "win32" | "wsl" = "win32", scroll = 0) {
  const app = await createTestRenderer({ width: 60, height: 10, clock: new ManualClock() })
  const style = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, app.renderer.nativeScene)
  const node =
    kind === "text"
      ? new TextRenderable(app.renderer, { content, width: 60, ...(scroll ? { height: 1 } : {}) })
      : new CodeRenderable(app.renderer, { content, width: 60, syntaxStyle: style, filetype: "markdown", conceal: true })
  const hits: (string | undefined)[] = []
  node.onMouseUp = (event) => hits.push(clickedPath(app.renderer, event, platform)?.candidates.at(-1))
  app.renderer.root.add(node)
  await app.renderOnce()
  if (node instanceof CodeRenderable) await node.highlightingDone
  if (scroll) node.scrollY = scroll
  for (let i = 0; i < 10; i++) await app.renderOnce()
  const rows = app.captureCharFrame().split("\n")
  const find = (needle: string) => {
    const y = rows.findIndex((row) => row.includes(needle))
    if (y < 0) throw new Error(`not on screen: ${needle}\n${rows.join("\n")}`)
    return [rows[y]!.indexOf(needle), y] as const
  }
  return {
    app,
    hits,
    find,
    [Symbol.dispose]: () => {
      app.renderer.destroy()
      style.destroy()
    },
  }
}

const beta = "C:\\work\\notes\\beta.txt"

test("in concealed reasoning text, a line below a hidden code fence still maps to what is drawn", async () => {
  using view = await single("code", "First C:\\work\\notes\\alpha.txt\n\n```text\nRow " + beta + "\n```\n\nDone")
  const [x, y] = view.find("beta.txt")
  expect(view.app.captureCharFrame()).not.toContain("```")
  await view.app.mockMouse.click(x + 1, y)
  expect(view.hits).toEqual([beta])
  // The control row above it is unaffected.
  const [ax, ay] = view.find("alpha.txt")
  await view.app.mockMouse.click(ax, ay)
  expect(view.hits.at(-1)).toBe("C:\\work\\notes\\alpha.txt")
})

test("zero-width characters take no cell", async () => {
  using view = await single("text", "Cafe\u0301\u200B: " + beta)
  // The drawn "C" of the path is in cell 6 (the frame text also holds the combining accent, so it is not searched);
  // a miscount would land on the space before it.
  await view.app.mockMouse.click(6, 0)
  expect(view.hits).toEqual([beta])
})

test("a press and release on different cells with no motion between them is not a click", async () => {
  using view = await single("text", "Path: " + beta)
  const [x, y] = view.find("beta.txt")
  await view.app.mockMouse.emitMouseEvent("down", 0, y)
  await view.app.mockMouse.emitMouseEvent("up", x, y)
  expect(view.hits).toEqual([undefined])
  await view.app.mockMouse.click(x, y)
  expect(view.hits.at(-1)).toBe(beta)
})

test("under WSL the nearer of a Windows and a Linux path wins", async () => {
  using view = await single("text", "C:/work/a.txt or /home/test/report.txt", "wsl")
  const [x, y] = view.find("report")
  await view.app.mockMouse.click(x, y)
  const [cx, cy] = view.find("a.txt")
  await view.app.mockMouse.click(cx, cy)
  expect(view.hits).toEqual(["/home/test/report.txt", "C:/work/a.txt"])
})

test("a text block scrolled inside itself maps the click to the row it shows", async () => {
  using view = await single("text", "First C:\\work\\notes\\alpha.txt\nRow " + beta + "\nDone", "win32", 1)
  const [x, y] = view.find("beta.txt")
  await view.app.mockMouse.click(x, y)
  expect(view.hits).toEqual([beta])
})

test("ACF: a literal path with escaped separators in prose reveals the exact folder the renderer draws", async () => {
  const written = deep.replaceAll("\\", "\\\\")
  using view = await mount(`Folder: ${written}.`, 100, 12, [deep])
  expect(await shown(await view.click(deep))).toBe(deep)
})

test("ACF: Windows prose paths keep punctuation-prefixed segments and clicks use the displayed spelling", async () => {
  const sentence = String.raw`C:\fixture\-drafts\.github\_report_\result.md`
  const list = String.raw`C:\.github\issue.md`
  const forward = "C:/fixture/.github/forward.md"
  const quoted = String.raw`C:\Program Files\_child\readme.md`
  const lines = [
    `Sentence: ${sentence}.`,
    `- List: ${list}`,
    `Forward: ${forward}`,
    `Quoted: "${quoted}"`,
    String.raw`Escape: \*emphasis\*`,
  ]
  using view = await mount(lines.join("\n\n"), 105, 22, ["Sentence:", "List:", "*emphasis*"], { platform: "win32" })
  expect(view.rows().some((row) => row.includes(`${sentence}.`))).toBe(true)
  for (const name of [sentence, list, forward, quoted]) {
    const [x, y] = view.cell(name)
    expect(await view.clickAt(x + name.length - 1, y)).toEqual([name])
  }
  expect(await view.click("emphasis")).toBeUndefined()
})

test("ACF: backslash restoration does not unescape emphasis, code delimiters or entities", async () => {
  const init = String.raw`C:\fixture\__init__.py`
  // Even 0.8 drew the ordinary closing emphasis here. The backslash is restored; other Markdown keeps its meaning.
  const shownInit = String.raw`C:\fixture\_init_.py`
  const tick = "C:\\fixture\\`b\\`c.txt"
  const entity = String.raw`C:\fixture\&amp;b.txt`
  const lineEnd = String.raw`C:\fixture\_folder` + "\\"
  const prose = `Init: ${init}\n\nTick: ${tick}\n\nEntity: ${entity}\n\nEOL: ${lineEnd}\nContinued.`
  using view = await mount(prose, 100, 19, ["Init:", "Tick:", "Entity:", "Continued."], { platform: "win32" })
  for (const displayed of [shownInit, tick, entity]) {
    const [x, y] = view.cell(displayed)
    expect(await view.clickAt(x + displayed.length - 1, y)).toEqual([displayed])
  }
  expect(await view.click(lineEnd)).toContain(lineEnd)
  // The same backtick can close an actual code span; a directory's trailing separator must not consume it.
  const code = `\`${lineEnd}\` outside`
  expect(pathAt(code, 2, "win32")?.candidates).toEqual([lineEnd])
  expect(pathAt(code, lineEnd.length + 1, "win32")).toBeUndefined()
  // A regular hard break outside a path is not rewritten.
  const ordinary = "A Markdown break\\\nnext."
  expect(windowsPathMarkdown(ordinary)).toBe(ordinary)
})

test("ACF: code and destinations stay literal source; rendered link labels keep their own target", async () => {
  const code = String.raw`C:\fixture\_code\example.txt`
  const indented = String.raw`C:\fixture\_indented\example.txt`
  const fenced = String.raw`C:\fixture\_fenced\example.txt`
  const label = String.raw`C:\fixture\_label\link.txt`
  const raw = String.raw`C:\fixture\_raw\target.txt`
  const uri = "file:///C:/fixture/_correct/target.txt"
  const explicit = `[${label}](${uri})`
  const controls = [
    `Code: \`${code}\``,
    `    indent ${indented}`,
    "```text\n" + fenced + "\n```",
    `[Native destination](<${raw}>)`,
    `[${label}]: ${uri}\n\n[${label}] or [${label}][]`,
    String.raw`C:\\fixture\\_already\encoded.md`,
    String.raw`Escape: \*emphasis\*`,
  ]
  for (const input of controls) expect(windowsPathMarkdown(input)).toBe(input)
  const input = [explicit, ...controls.slice(0, 4)].join("\n\n")
  using view = await mount(input, 100, 24, ["Native destination", "indent"], { platform: "win32" })
  for (const name of [code, indented, fenced]) expect(await view.click(name)).toEqual([name])
  expect(await view.click(label)).toBeUndefined() // An explicit link owns the click, not the Windows path in its label.
  const target = view.app.renderer.getLinkAt(...view.cell(label))
  expect(target).toBe(uri)
  expect(linkPaths(target!, "win32")).toEqual(["C:/fixture/_correct/target.txt"])
  // An unencoded link destination still means what native Markdown parses; the display fix cannot retarget the link.
  expect(view.app.renderer.getLinkAt(...view.cell("Native destination"))).toBe(String.raw`C:\fixture_raw\target.txt`)
})

test("ACF: UNC paths retain their two separators without changing network refusal or local WSL reveal", async () => {
  const remote = String.raw`\\nas\share\_private\report.md`
  const wsl = String.raw`\\wsl$\Ubuntu\.config\config.json`
  using view = await mount(`Remote: ${remote}\n\nWSL: ${wsl}`, 100, 10, ["Remote:", "WSL:"], { platform: "wsl" })
  const calls: string[][] = []
  const plans: Reveal[] = []
  const options = {
    platform: "wsl",
    output: async (args: string[]) => (calls.push(args), plain + "\n"),
    run: async (plan: Reveal) => (plans.push(plan), true),
  } as const
  const remoteHit = await view.click(remote)
  expect(remoteHit).toEqual([remote])
  expect(await reveal(remoteHit!, options)).toEqual({ type: "network", path: remote })
  expect(calls).toEqual([])
  expect(plans).toEqual([])
  const wslHit = await view.click(wsl)
  expect(wslHit).toEqual([wsl])
  expect(await reveal(wslHit!, options)).toEqual({ type: "shown", path: wsl })
  expect(calls).toEqual([["wslpath", "-u", wsl]])
  expect(plans).toEqual([planReveal(wsl, "wsl")!])
})

test("ACF: table paths cannot be confused with the same spelling in another row without a separator", async () => {
  const correct = String.raw`C:\fixture\_row\cell.md`
  const distinct = String.raw`C:\fixture_row\cell.md`
  using view = await mount(`| Path |\n| :--- |\n| ${correct} |\n| ${distinct} |`, 100, 14, ["Path"], {
    platform: "win32",
  })
  expect(await view.click(correct)).toEqual([correct])
  expect(await view.click(distinct)).toEqual([distinct])
})

test("ACF: path rendering does not put escape bytes into Markdown source or a streaming code span", async () => {
  const path = String.raw`C:\fixture\_code\sample.md`
  const earlier = String.raw`C:\fixture\.github\sample.md`
  const input = `First: ${earlier}\n\nProvisional: \`${path}\n`
  expect(windowsPathMarkdown(input, true)).toBe(
    `First: ${String.raw`C:\fixture\\\.github\sample.md`}\n\nProvisional: \`${path}\n`,
  )
  using source = await mount(input, 90, 10, ["First:", "Provisional:"], { platform: "win32", conceal: false })
  expect(await source.click(earlier)).toContain(earlier)
  expect(await source.click(path)).toEqual([path])
  using live = await mount(input, 90, 10, ["First:", "Provisional:"], { platform: "win32", streaming: true })
  expect(await live.click(earlier)).toEqual([earlier])
  expect(await live.click(path)).toEqual([path])
})
