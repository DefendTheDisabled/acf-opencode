/**
 * Finds the absolute file path under a click in transcript text. Nothing here runs until a click: the caller passes the
 * clicked block's text and the offset of the clicked character, and at most `MAX` characters either side are read.
 */

export type PathFlavor = "win32" | "posix"

export interface PathHit {
  /** Offset of the path's first character. */
  start: number
  /**
   * Readings of the path in order of preference; the caller takes the first that exists. A quoted path is read
   * exactly, then without a line suffix such as ":12". An unquoted path may contain spaces, so it offers, longest
   * first, a reading that ends at each of the first eight spaces after the click (and at its end when there are fewer).
   * Only readings that reach the clicked character are offered.
   */
  candidates: string[]
  /** The path was quoted, or the click came before its first space, so a missing file is worth reporting. */
  certain: boolean
}

const MAX = 1024
const CUTS = 8
const CLOSER: Record<string, string> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "<": ">",
  "\u201c": "\u201d",
  "\u2018": "\u2019",
}
// Line breaks and other control characters, the code-span backtick and characters Windows forbids in names end a path.
const STOP: Record<PathFlavor, RegExp> = {
  win32: /[\u0000-\u001f<>"|?*`]/,
  posix: /[\u0000-\u001f<>"|`]/,
}

function stopsAt(text: string, offset: number, flavor: PathFlavor) {
  // ACF V2-90: a literal backtick can start a Windows path segment. An opening quote still owns its closing tick.
  return (
    STOP[flavor].test(text[offset]!) &&
    !(flavor === "win32" && text[offset] === "`" && (text[offset - 1] === "\\" || text[offset - 1] === "/"))
  )
}
// A path starts at a word boundary: "s:/" in "https://" and "/or" in "and/or" are not starts.
const WORDISH = /[A-Za-z0-9_\-.$%~@:/\\]/

function startsAt(text: string, index: number, flavor: PathFlavor) {
  if (index > 0 && WORDISH.test(text[index - 1]!)) return false
  const char = text[index]!
  if (flavor === "posix") return (char === "/" || (char === "~" && text[index + 1] === "/")) && plausible(text.slice(index, index + 3), flavor)
  if (/[A-Za-z]/.test(char) && text[index + 1] === ":") return text[index + 2] === "\\" || text[index + 2] === "/"
  // \\server\share or //server/share, found so that the caller can refuse it
  return (char === "\\" || char === "/") && text[index + 1] === char && plausible(text.slice(index, index + 260), flavor)
}

function plausible(path: string, flavor: PathFlavor) {
  if (flavor === "posix") return /^(?:\/|~\/)[^\s/]/.test(path)
  return /^(?:[A-Za-z]:[\\/][^\\/\s]|([\\/])\1[^\\/\s]+[\\/][^\\/\s])/.test(path)
}

// A start inside a URL, as in "https://host/?file=C:/x" or "file:/a/b?f=C:/x", belongs to the URL. The token is the text
// since the last space; a scheme has two or more letters, so a drive letter is not one.
function inUrl(text: string, start: number) {
  let from = start
  while (from > 0 && start - from < MAX && !/\s/.test(text[from - 1]!)) from--
  return /[A-Za-z][A-Za-z0-9+.-]+:\//.test(text.slice(from, start))
}

// A line reference after a path: "file.ts:12:5", "file.ts#L12-L20".
const LINE = /(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/

/** Drops what prose and tools put after a path: a line reference, sentence punctuation, an unopened bracket. */
function trimTail(token: string): string {
  const value = token.trimEnd().replace(LINE, "").replace(/[.,;:!?'"*_\u2026]+$/, "")
  const closer = [")", "]", "}"].find((char) => value.endsWith(char))
  const opener = closer && { ")": "(", "]": "[", "}": "{" }[closer]
  const unbalanced = closer && opener && count(value, closer) > count(value, opener)
  const trimmed = unbalanced ? value.slice(0, -1) : value
  return trimmed === token ? trimmed : trimTail(trimmed)
}

function count(text: string, char: string) {
  return text.split(char).length - 1
}

/** The absolute path containing `offset`, if any. Pure; reads no more than `MAX` characters either side. */
export function pathAt(text: string, offset: number, flavor: PathFlavor): PathHit | undefined {
  if (offset < 0 || offset >= text.length) return
  if (stopsAt(text, offset, flavor)) return
  const floor = Math.max(0, offset - MAX)
  for (let start = offset; start >= floor; start--) {
    if (text[start] === "\n" || text[start] === "\r") return
    if (!startsAt(text, start, flavor) || inUrl(text, start)) continue
    const closer = start > 0 ? CLOSER[text[start - 1]!] : undefined
    const ceiling = Math.min(text.length, start + MAX)
    let end = start
    while (end < ceiling && text[end] !== closer && !stopsAt(text, end, flavor)) end++
    if (offset >= end) return
    const run = text.slice(start, end)
    const quoted = closer !== undefined && text[end] === closer
    // Quoted: the exact text, then without a line reference read as a citation (":12" cannot be in a Windows name;
    // "#L12" can, so a missing "x.md#L12" shows "x.md"). Unquoted: up to
    // eight readings, longest first, ending at the run's end when that end is known (it is not the MAX limit) and at
    // the first spaces after the click.
    const after = [...run.matchAll(/ /g)].map((match) => match.index!).filter((index) => start + index > offset)
    const known = end < ceiling || end === text.length
    const cuts = [...(known ? [run.length] : []), ...after.slice(0, known ? CUTS - 1 : CUTS).toReversed()]
    const readings = quoted ? [run, run.replace(LINE, "")] : cuts.map((cut) => trimTail(run.slice(0, cut)))
    const candidates = [
      ...new Set(readings.filter((path) => plausible(path, flavor) && start + path.length > offset)),
    ]
    if (candidates.length === 0) return
    const space = run.indexOf(" ")
    return { start, candidates, certain: quoted || space < 0 || offset < start + space }
  }
}
