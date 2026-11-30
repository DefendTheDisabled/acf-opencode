/** @jsxImportSource @opentui/solid */
import { expect, spyOn, test } from "bun:test"
import { MarkdownRenderable, SyntaxStyle } from "@opentui/core"
import { createTestRenderer, ManualClock, setRendererCapabilities } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createRoot, createSignal, onCleanup } from "solid-js"
import { createWindowsPathContent } from "../../src/ui/windows-path-content"
import * as markdown from "../../src/ui/windows-path-markdown"

const raw = String.raw
const tick = "`"
const sample = raw`C:\a\_b`
const lossy = raw`C:\a_b`
const trailing = raw`C:\a\b` + "\\"
const header = raw`C:\h\_x`
const uri = "file:///C:/a/_b"
type Case = [name: string, source: string, drawn: string, unchanged?: boolean, target?: string]
const segments = "_b .github\\x -x #x (x) [x] {x} ~x !x $x 'x @x +x =x &x %x ,x".split(" ")

// ACF V2-90: Micromark chooses edit offsets, but OpenTUI owns the actual Markdown grammar. Re-run against every
// OpenTUI update. These are the cross-family review's cases (with explicit expectations) plus four opposed controls.
const cases: Case[] = [
  ...segments.map((segment): Case => [segment, `C:\\a\\${segment}`, `C:\\a\\${segment}`]),
  ["worktree", raw`C:\fixture\project\_agent-worktrees\repo`, raw`C:\fixture\project\_agent-worktrees\repo`],
  ["letter and digit", raw`C:\a\b1\9z`, raw`C:\a\b1\9z`, true],
  ["asterisk glob", raw`C:\a\*b*`, raw`C:\a*b*`, true],
  ["bold", `**${sample}**`, sample],
  ["heading", `# H ${sample}`, `H ${sample}`],
  ["list", `- L ${sample}`, `- L ${sample}`],
  ["quote", `> Q ${sample}`, `│ Q ${sample}`],
  ["code span", `S ${tick}${sample}\\.c${tick}`, `S ${sample}\\.c`, true],
  ["fence", `\`\`\`\nF ${sample}\\.c\n\`\`\``, `F ${sample}\\.c`, true],
  ["end of line", `E ${trailing}\nnext line`, `E ${trailing}\nnext line`],
  ["table body", `| T | v |\n|---|---|\n| ${sample} | x |`, `T │ v\n${sample} │ x`],
  ["ordinary double-underscore emphasis", raw`C:\proj\__init__.py`, raw`C:\proj\_init_.py`],
  ["escaped opening underscore", raw`C:\fixture\_draft_ here`, raw`C:\fixture\_draft_ here`],
  ["literal backticks", "C:\\a\\`b\\`c", "C:\\a\\`b\\`c"],
  ["escape before entity text", raw`C:\a\&amp;b`, raw`C:\a\&amp;b`],
  [
    "two paths",
    raw`C:\x\_agent-worktrees and C:\y\_test-runs\.cache`,
    raw`C:\x\_agent-worktrees and C:\y\_test-runs\.cache`,
  ],
  ["sentence underscore", `See ${sample}.`, `See ${sample}.`],
  ["sentence dot", raw`See C:\a\.github.`, raw`See C:\a\.github.`],
  ["parentheses", `(see ${sample})`, `(see ${sample})`],
  ["quoted spaces", raw`"C:\My Files\_x" and 'C:\a\_b',`, raw`"C:\My Files\_x" and 'C:\a\_b',`],
  ["link label and raw destination", `[${sample}](${sample})`, sample, false, lossy],
  ["angle destination", `[open](<${sample}>)`, "open", true, lossy],
  ["file URL", `[${sample}](${uri})`, sample, false, uri],
  ["UNC", raw`\\server\share\_x`, raw`\\server\share\_x`],
  ["WSL dollar", raw`\\wsl$\Ubuntu\home\.config`, raw`\\wsl$\Ubuntu\home\.config`],
  ["WSL localhost", raw`\\wsl.localhost\Ubuntu\_x`, raw`\\wsl.localhost\Ubuntu\_x`],
  [
    "genuine Markdown escapes",
    raw`Use \*literal\* and \_under\_ and \# hash`,
    "Use *literal* and _under_ and # hash",
    true,
  ],
  ["mixed genuine escapes", raw`\*x\* ${sample} \*y\*`, `*x* ${sample} *y*`],
  ["JSON-escaped path", raw`C:\\fixture\\_x`, raw`C:\fixture\_x`, true],
  ["indented code", `para\n\n    ${sample}\n\nafter`, `para\n${sample}\nafter`, true],
  ["lazy paragraph", `para\n    ${sample}`, `para\n${sample}`],
  ["inline HTML", `<b>${sample}</b>`, `<b>${sample}</b>`],
  ["HTML block", `<div>\n${sample}\n</div>`, `<div>\n${sample}\n</div>`, true],
  ["unmatched backtick", tick + sample, tick + sample],
  ["escaped opening backtick", "\\" + tick + sample + tick, tick + sample + tick],
  ["double backtick", tick.repeat(2) + sample + tick.repeat(2), sample, true],
  ["strikethrough boundary", `~~${sample}~~`, lossy, true],
  ["asterisk emphasis", `*${sample}*`, sample],
  ["reference destination", `[x][r]\n\n[r]: ${sample}`, "x", true, lossy],
  ["shortcut reference label", `[${sample}]\n\n[${sample}]: https://example.com`, lossy, true, "https://example.com"],
  ["angle-wrapped path", `<${sample}>`, `<${sample}>`],
  ["setext heading", `${sample}\n---`, `${sample}\n---`],
  ["tilde fence", `~~~\n${sample}\n~~~`, sample, true],
  ["continued list", `- item\n  ${sample}`, `- item\n  ${sample}`],
  ["list in quote", `> - ${sample}`, `│ - ${sample}`],
  ["escaped table pipe", `| a | b |\n|---|---|\n| ${sample} \\| x | y |`, `a │ b\n${sample} | x │ y`],
  ["table header", `| ${header} | b |\n|---|---|\n| 1 | 2 |`, `${header} │ b\n1 │ 2`],
  ["image alt", `![${sample}](x.png)`, lossy, true, "x.png"],
  ["hard break and second path", `line ${trailing}\nnext C:\\c\\_d`, `line ${trailing}\nnext C:\\c\\_d`],
  ["HTML comment", `<!-- ${sample} -->`, `<!-- ${sample} -->`, true],
  ["HTML pre block", `<pre>\n${sample}\n</pre>`, `<pre>\n${sample}\n</pre>`, true],
  ["paragraph between HTML blocks", `<details>\n\n${sample}\n\n</details>`, `<details>\n${sample}\n</details>`],
  ["not a GFM table", `| a | b |\n|---|\n| ${sample} | x |`, `| a | b |\n|---|\n| ${sample} | x |`],
  ["indented code in list", `- item\n\n      ${sample}`, `- item\n  ${sample}`, true],
  ["multi-line code span", `${tick}${sample}\nmore${tick}`, `${sample} more`, true],
  ["unequal backtick runs", tick.repeat(2) + sample + tick, tick.repeat(2) + sample + tick],
  ["fence in quote", `> \`\`\`\n> ${sample}\n> \`\`\``, `│ ${sample}`, true],
  ["ordered list", `1. ${sample}`, `1. ${sample}`],
  ["checked list", `- [x] ${sample}`, `- ☑ ${sample}`],
  ["code in table", `| c |\n|---|\n| ${tick}${sample}${tick} |`, `c\n${sample}`, true],
  ["question-mark glob", raw`C:\a\?b`, raw`C:\a?b`, true],
  ["underscore emphasis boundary", `_${sample}_`, lossy, true],
  ["collapsed reference label", `[${sample}][]\n\n[${sample}]: ${uri}`, lossy, true, uri],
  ["unclosed fence", `\`\`\`\n${sample}`, sample, true],
]

function frame(text: string) {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line && !/^[┌├└─┬┼┴┐┤┘ ]+$/.test(line))
    .map((line) =>
      line.startsWith("│") && line.endsWith("│")
        ? line
            .slice(1, -1)
            .split("│")
            .map((cell) => cell.trim())
            .join(" │ ")
        : line,
    )
    .join("\n")
}

async function draw(content: string, hyperlinks = true) {
  const app = await createTestRenderer({ width: 120, height: 14 })
  const style = SyntaxStyle.fromStyles({ default: { fg: "#fff" } }, app.renderer.nativeScene)
  const targets = new Set<string>()
  try {
    // ACF: pin the label presentation on this disposable renderer, not in the process environment.
    setRendererCapabilities(app.renderer, { hyperlinks })
    const node = new MarkdownRenderable(app.renderer, {
      width: 118,
      content,
      conceal: true,
      syntaxStyle: style,
      inlineHook: (spans) => {
        for (const span of spans) if (span.link) targets.add(span.link.url)
        return spans
      },
    })
    app.renderer.root.add(node)
    for (let i = 0; i < 4; i++) await app.renderOnce()
    return { text: frame(app.captureCharFrame()), targets: [...targets] }
  } finally {
    app.renderer.destroy()
    style.destroy()
  }
}

for (const [label, source, drawn, unchanged, target] of cases) {
  test(`native Markdown path drift: ${label}`, async () => {
    const presentation = markdown.windowsPathMarkdown(source)
    const expected = { text: drawn, targets: target === undefined ? [] : [target] }
    if (unchanged) {
      expect(presentation).toBe(source)
      expect(await draw(presentation)).toEqual(expected)
      return
    }
    const unmodified = await draw(source)
    expect(unmodified.text).not.toBe(drawn)
    expect(unmodified.targets).toEqual(expected.targets)
    expect(await draw(presentation)).toEqual(expected)
  })
}

test("native Markdown without hyperlinks shows the repaired Windows path and its destination", async () => {
  const content = markdown.windowsPathMarkdown(`[${sample}](${uri})`)
  expect(await draw(content, false)).toEqual({ text: `${sample} (${uri})`, targets: [uri] })
})

test("throttles parsing, catches up during a pause, and caches only finished content by exact text", () => {
  const first = `Throttle A: ${sample}`
  const second = `\n\nThrottle B: ${raw`C:\a\.config`}`
  const replacement = `Replacement: ${raw`D:\work\_reply`}`
  const final = replacement + second
  const firstFixed = markdown.windowsPathMarkdown(first, true)
  const bothFixed = markdown.windowsPathMarkdown(first + second, true)
  const finalFixed = markdown.windowsPathMarkdown(final)
  const clock = new ManualClock()
  const transform = spyOn(markdown, "windowsPathMarkdown")
  try {
    createRoot((dispose) => {
      try {
        const [source, setSource] = createSignal(first)
        const [streaming, setStreaming] = createSignal(true)
        const [rendered, setRendered] = createSignal(true)
        const content = createWindowsPathContent(source, streaming, clock, rendered)
        expect(content()).toBe(firstFixed)
        expect(transform).toHaveBeenCalledTimes(1)
        for (let i = 1; i <= second.length; i++) setSource(first + second.slice(0, i))
        expect(content()).toBe(firstFixed + second)
        expect(transform).toHaveBeenCalledTimes(1)
        expect(clock.pendingTimerCount).toBe(1)
        clock.advance(249)
        expect(content()).toBe(firstFixed + second)
        clock.advance(1)
        expect(content()).toBe(bothFixed)
        expect(transform).toHaveBeenCalledTimes(2)

        setSource(replacement)
        expect(content()).toBe(replacement)
        expect(clock.pendingTimerCount).toBe(1)
        batch(() => {
          setSource(final)
          setStreaming(false)
        })
        expect(content()).toBe(finalFixed)
        expect(clock.pendingTimerCount).toBe(0)
        expect(transform.mock.calls[2]).toEqual([final])
        setRendered(false)
        expect(content()).toBe(final)
        setRendered(true)
        expect(content()).toBe(finalFixed)
        expect(transform).toHaveBeenCalledTimes(3)

        // An abandoned part must not parse after it unmounts.
        setStreaming(true)
        setSource(final + " and more")
        expect(clock.pendingTimerCount).toBe(1)
      } finally {
        dispose()
      }
    })
    expect(clock.pendingTimerCount).toBe(0)
    clock.advance(1_000)
    expect(transform).toHaveBeenCalledTimes(4)
    createRoot((dispose) => {
      try {
        const content = createWindowsPathContent(
          () => final,
          () => false,
          clock,
        )
        expect(content()).toBe(finalFixed)
        expect(transform).toHaveBeenCalledTimes(4)
      } finally {
        dispose()
      }
    })
  } finally {
    transform.mockRestore()
  }
})

test("the throttled native stream finishes with the same frame as one exact render", async () => {
  const [source, setSource] = createSignal("")
  const [streaming, setStreaming] = createSignal(true)
  const clock = new ManualClock()
  const label = raw`C:\e\_f`
  const body = `Done: ${sample}, see ${tick}${raw`C:\c\_d`}${tick} and [${label}][file] then ${raw`C:\g\.h and \*lit\* end.`}`
  const text = `${body}\n\n[file]: ${uri}`
  const expected = await draw(markdown.windowsPathMarkdown(text))
  expect(expected.text).toBe(raw`Done: C:\a\_b, see C:\c\_d and C:\e\_f then C:\g\.h and *lit* end.`)
  expect(expected.targets).toEqual([uri])
  function Reply() {
    const renderer = useRenderer()
    setRendererCapabilities(renderer, { hyperlinks: true })
    const content = createWindowsPathContent(source, streaming, renderer.clock)
    const style = SyntaxStyle.fromStyles({ default: { fg: "#fff" } }, renderer.nativeScene)
    onCleanup(() => style.destroy())
    return <markdown width={118} content={content()} streaming={streaming()} conceal syntaxStyle={style} />
  }
  const app = await testRender(() => <Reply />, { width: 120, height: 14, clock })
  try {
    for (let n = 1; n <= body.length; n++) {
      setSource(text.slice(0, n))
      clock.advance(15)
      await app.renderOnce()
      expect(frame(app.captureCharFrame())).not.toContain("\\\\")
    }
    // Refresh with the reference still unresolved, then finish its definition inside the throttle window.
    clock.advance(250)
    setSource(text)
    await app.renderOnce()
    expect(frame(app.captureCharFrame())).not.toBe(expected.text)
    setStreaming(false)
    for (let i = 0; i < 4; i++) await app.renderOnce()
    const capture = app.captureCharFrame()
    expect(frame(capture)).toBe(expected.text)
    const rows = capture.split("\n")
    const row = rows.findIndex((line) => line.includes(label))
    expect(row).toBeGreaterThanOrEqual(0)
    expect(app.renderer.getLinkAt(rows[row]!.indexOf(label), row)).toBe(uri)
  } finally {
    app.renderer.destroy()
  }
})

test("an unfinished HTML tag cannot carry escaped separators into a raw attribute", () => {
  const first = `Earlier: ${sample}\n\n`
  const partial = `<b data-path=${sample}`
  const fixed = markdown.windowsPathMarkdown(first)
  expect(markdown.windowsPathMarkdown(first + partial, true)).toBe(fixed + partial)
  expect(markdown.windowsPathMarkdown(first + partial + ">", true)).toBe(fixed + partial + ">")
  expect(markdown.windowsPathMarkdown(first + `< comparison ${sample}`, true)).toBe(
    fixed + markdown.windowsPathMarkdown(`< comparison ${sample}`),
  )
})
