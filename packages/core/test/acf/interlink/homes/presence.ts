// CP-ocp-115 §9.1: one path watched by bounded polling, for a "not observed present" negative across a span (H-NO-TEST-HOME
// guard busy (b): no native registration seen while the helper holds the lease). Each observation is one `lstat`, which
// never follows a link at the last component: absent only on ENOENT, any entry present (a dangling link included), any
// other error unreadable. A read observes the name at some instant between its start and its completion, so the watch's
// resolution is the conservative bracket from one read's start to the next read's completion (the watch's own start to
// the first read's completion included): a presence lasting longer than that, inside the watched span, is observed. A
// bracket above the declared resolution is a lost observation, never a negative. Polling cannot prove uninterrupted
// absence; a shorter presence can fall between two reads.
import { lstat } from "node:fs/promises"

export type Presence = "absent" | "present" | "unreadable"

/** One `lstat` of `file`: absent only when the name does not exist. */
export async function presenceOf(file: string): Promise<Presence> {
  try {
    await lstat(file)
    return "present"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"
  }
}

/** The observations kept for the record: every one that was not absent, the first `NOTED`. */
const NOTED = 20

export type PresenceWatch = {
  readonly observations: number
  readonly spanMs: number
  /**
   * The watch's resolution: the largest interval from one read's start to the next read's completion, and from the
   * watch's start to the first read's completion. Two consecutive observation instants are never further apart.
   */
  readonly maxBracketMs: number
  /** The largest interval between consecutive read starts: the poll-start interval, informational, not a bound. */
  readonly maxStartIntervalMs: number
  readonly notAbsentCount: number
  readonly presentCount: number
  readonly unreadableCount: number
  /** Milliseconds after the watch began: the read's start and completion, and what it saw. */
  readonly notAbsent: readonly { readonly atMs: number; readonly endMs: number; readonly result: Exclude<Presence, "absent"> }[]
}

/**
 * Watch `file` from now until `stop()`: one observation at once, then one every `intervalMs` after the previous
 * returned, and a final one begun after `stop` was asked. A read that throws counts as unreadable. `began` is the
 * watch's start in `performance.now()`, so a caller can place its own marks in the watch's frame.
 */
export function watchPresence(file: string, intervalMs: number, read: (file: string) => Promise<Presence> = presenceOf) {
  const began = performance.now()
  let previousStart = began
  let previousStartOfRead: number | undefined
  let maxBracket = 0
  let maxStartInterval = 0
  let observations = 0
  let notAbsentCount = 0
  let presentCount = 0
  let unreadableCount = 0
  const notAbsent: { atMs: number; endMs: number; result: Exclude<Presence, "absent"> }[] = []
  let stopping = false
  const observe = async () => {
    const at = performance.now()
    if (previousStartOfRead !== undefined) maxStartInterval = Math.max(maxStartInterval, at - previousStartOfRead)
    const result = await read(file).catch((): Presence => "unreadable")
    const end = performance.now()
    // From the previous read's start (or the watch's own) to this read's completion: the two observation instants lie
    // inside it, so they are never further apart.
    maxBracket = Math.max(maxBracket, end - previousStart)
    previousStart = at
    previousStartOfRead = at
    observations++
    if (result === "absent") return
    notAbsentCount++
    if (result === "present") presentCount++
    else unreadableCount++
    if (notAbsent.length < NOTED) notAbsent.push({ atMs: Math.floor(at - began), endMs: Math.ceil(end - began), result })
  }
  const loop = (async () => {
    while (true) {
      await observe()
      if (stopping) return
      await Bun.sleep(intervalMs)
    }
  })()
  return {
    began,
    async stop(): Promise<PresenceWatch> {
      stopping = true
      await loop
      await observe()
      return {
        observations, spanMs: Math.round(performance.now() - began), maxBracketMs: Math.ceil(maxBracket),
        maxStartIntervalMs: Math.ceil(maxStartInterval), notAbsentCount, presentCount, unreadableCount, notAbsent,
      }
    },
  }
}
