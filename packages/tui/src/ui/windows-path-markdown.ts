import { parse, postprocess, preprocess } from "micromark"
import { gfm } from "micromark-extension-gfm"

const extensions = [gfm()]
const root = /(?<![\w.$%~@:/\\-])(?:[A-Za-z]:[\\/]|\\{2,4}(?!\\))/
const escape = /\\[\r\n\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/
const tokenEnd = /[\s<>:"|?*`]/
const quotedEnd = /[\u0000-\u001f<>:"|?*`]/
const closers: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" }
const prose = new Set([
  "paragraph",
  "atxHeadingText",
  "setextHeadingText",
  "tableContent",
  "emphasisText",
  "strongText",
  "strikethroughText",
  "labelText",
])

type Token = ReturnType<typeof postprocess>[number][1]
type Escape = "characterEscape" | "hardBreakEscape"
type Edit = { index: number; prefix: string }

export function needsWindowsPathMarkdown(source: string) {
  return root.test(source) && escape.test(source)
}

/** ACF V2-90: consume Windows path tokens only inside one contiguous run of visible Markdown prose. */
function collect(run: string, offset: number, escapes: ReadonlyMap<number, Escape>, edits: Edit[]) {
  const roots = new RegExp(root, "g")
  for (let match = roots.exec(run); match && roots.lastIndex < run.length; match = roots.exec(run)) {
    const start = match.index
    const prefix = match[0]
    const body = roots.lastIndex
    const closer = closers[run[start - 1] ?? ""]
    const close = closer ? run.indexOf(closer, body) : -1
    const stop = close < 0 ? tokenEnd : quotedEnd
    const limit = close < 0 ? run.length : close
    let end = body
    while (end < limit) {
      const literalTick = run[end] === "`" && escapes.get(offset + end - 1) === "characterEscape"
      if (!literalTick && stop.test(run[end]!)) break
      end++
    }
    roots.lastIndex = end
    if (end === body) continue
    const unc = prefix.startsWith("\\")
    if (unc && !/^[^\\/\s]+[\\/]+[^\\/\s]/.test(run.slice(body, end))) continue
    // Two written UNC backslashes would display as one. A root already encoded as four is left alone.
    if (unc && prefix.length === 2 && escapes.has(offset + start)) edits.push({ index: offset + start, prefix: "\\\\" })
    for (let i = unc ? body : start + 2; i < end; i++) {
      if (run[i] !== "\\") continue
      const separator = i
      while (i + 1 < end && run[i + 1] === "\\") i++
      if (i !== separator) continue
      const index = offset + separator
      const kind = escapes.get(index)
      if (kind === "characterEscape" && i + 1 < end && run[i + 1] !== "/") edits.push({ index, prefix: "\\\\" })
      if (kind === "hardBreakEscape" && i + 1 === end) edits.push({ index, prefix: "\\" })
    }
  }
}

/**
 * ACF V2-90: OpenTUI 0.9 removes the backslash in e.g. `C:\work\_draft`. Insert an escaped backslash in front
 * of the Markdown escape, preserving both the separator and the literal punctuation (doubling alone could open
 * emphasis). Use lexer offsets, not a source-to-display search: a matching spelling can belong to a different cell,
 * code span, or hidden link destination. The click handler reads the rendered text, never these source offsets.
 * Call only for rendered Markdown. The stored answer and Markdown source mode stay unchanged.
 */
export function windowsPathMarkdown(source: string, streaming = false) {
  if (!needsWindowsPathMarkdown(source)) return source
  const events = postprocess(
    parse({ extensions })
      .document()
      .write(preprocess()(source, "utf8", true)),
  )
  const stack: Token[] = []
  const edits: Edit[] = []
  const escapes = new Map<number, Escape>()
  let start = 0
  let end = 0
  let skip: Token | undefined
  for (const [action, token] of events) {
    if (action === "exit") {
      stack.pop()
      if (skip === token) skip = undefined
      continue
    }
    const parent = stack.at(-1)
    const link = stack.at(-2)
    stack.push(token)
    if (skip) continue
    if (token.type === "labelText" && parent?.type === "label" && link) {
      const suffix = source.slice(parent.end.offset, link.end.offset)
      // An image alt is not prose. A shortcut/collapsed reference's label is also its lookup key.
      if (link.type === "image" || (link.type === "link" && (suffix === "" || suffix === "[]"))) skip = token
    }
    const type = token.type
    const isEscape = type === "characterEscape" || type === "hardBreakEscape"
    if ((!isEscape && type !== "data") || !parent || !prose.has(parent.type)) continue
    const first = token.start.offset
    if (first !== end) {
      if (escapes.size) collect(source.slice(start, end), start, escapes, edits)
      escapes.clear()
      start = first
    }
    end = token.end.offset
    if (isEscape) escapes.set(first, type)
    if (streaming && type === "data") {
      // An append can finish a code span, link or HTML tag. Do not carry edits in that undecided suffix into the
      // completed construct (including between throttled refreshes).
      const pending = source.slice(first, end).search(/[\x60\x5b]|<(?=[A-Za-z!/?]|$)/)
      if (pending >= 0) {
        end = first + pending
        break
      }
    }
  }
  if (escapes.size) collect(source.slice(start, end), start, escapes, edits)
  if (!edits.length) return source
  const pieces: string[] = []
  let from = 0
  for (const edit of edits) {
    pieces.push(source.slice(from, edit.index), edit.prefix)
    from = edit.index
  }
  return pieces.join("") + source.slice(from)
}
