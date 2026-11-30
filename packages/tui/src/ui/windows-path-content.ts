import type { CliRenderer } from "@opentui/core"
import { createComputed, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { needsWindowsPathMarkdown, windowsPathMarkdown } from "./windows-path-markdown"

export const WINDOWS_PATH_STREAM_INTERVAL = 250
const CACHE_ENTRIES = 64
const CACHE_CODE_UNITS = 1_048_576
const finished = new Map<string, string>()
let units = 0

// ACF V2-90: share the bounded final-result cache with one-shot panels and append-only Mini scrollback.
export function completeWindowsPathContent(source: string) {
  if (!needsWindowsPathMarkdown(source)) return source
  const cached = finished.get(source)
  if (cached !== undefined) {
    finished.delete(source)
    finished.set(source, cached)
    return cached
  }
  const output = windowsPathMarkdown(source)
  const size = source.length + output.length
  if (size > CACHE_CODE_UNITS) return output
  while (finished.size >= CACHE_ENTRIES || units + size > CACHE_CODE_UNITS) {
    const entry = finished.entries().next().value
    if (!entry) break
    units -= entry[0].length + entry[1].length
    finished.delete(entry[0])
  }
  finished.set(source, output)
  units += size
  return output
}

/** ACF V2-90: keep native streaming between repairs. Never graft edits onto a replaced prefix. */
export function createWindowsPathContent(
  source: Accessor<string>,
  streaming: Accessor<boolean>,
  clock: CliRenderer["clock"],
  rendered: Accessor<boolean> = () => true,
) {
  const needed = createMemo(() => rendered() && needsWindowsPathMarkdown(source()))
  const [sample, setSample] = createSignal<{ source: string; output: string }>()
  let next = 0
  let timer: ReturnType<typeof clock.setTimeout> | undefined
  const cancel = () => {
    if (timer !== undefined) clock.clearTimeout(timer)
    timer = undefined
  }
  const refresh = (text: string) => {
    cancel()
    next = clock.now() + WINDOWS_PATH_STREAM_INTERVAL
    setSample({ source: text, output: windowsPathMarkdown(text, true) })
  }

  createComputed(() => {
    if (!needed() || !streaming()) {
      cancel()
      next = 0
      setSample(undefined)
      return
    }
    const text = source()
    const remaining = next - clock.now()
    if (remaining <= 0) refresh(text)
    // The last delta is repaired even if the stream pauses without completing.
    else if (timer === undefined) timer = clock.setTimeout(() => refresh(source()), remaining)
  })
  onCleanup(cancel)

  return createMemo(() => {
    const text = source()
    if (!needed()) return text
    // A final pass, never a streaming sample, owns the result used on later mounts.
    if (!streaming()) return completeWindowsPathContent(text)
    const last = sample()
    return last && text.startsWith(last.source) ? last.output + text.slice(last.source.length) : text
  })
}
