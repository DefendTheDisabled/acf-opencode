// CP-ocp-115 §9.1: one path watched by bounded polling, for a "never present" negative across a span (H-NO-TEST-HOME
// guard busy (b): no native registration while the helper holds the lease). Each observation is one `lstat`, which
// never follows a link at the last component: absent only on ENOENT, any entry present (a dangling link included), any
// other error unreadable. The negative is bounded by the largest gap between observations; a gap above the declared
// resolution is a lost observation, never a negative.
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
  /** The largest interval between consecutive observations, the watch's start and its final read included. */
  readonly maxGapMs: number
  readonly notAbsentCount: number
  /** Milliseconds after the watch began, and what was seen. */
  readonly notAbsent: readonly { readonly atMs: number; readonly result: Exclude<Presence, "absent"> }[]
}

/**
 * Watch `file` from now until `stop()`: one observation at once, then one every `intervalMs` after the previous
 * returned, and a final one begun after `stop` was asked. A read that throws counts as unreadable.
 */
export function watchPresence(file: string, intervalMs: number, read: (file: string) => Promise<Presence> = presenceOf) {
  const began = performance.now()
  let previous = began
  let maxGap = 0
  let observations = 0
  let notAbsentCount = 0
  const notAbsent: { atMs: number; result: Exclude<Presence, "absent"> }[] = []
  let stopping = false
  const observe = async () => {
    const at = performance.now()
    maxGap = Math.max(maxGap, at - previous)
    previous = at
    const result = await read(file).catch((): Presence => "unreadable")
    observations++
    if (result === "absent") return
    notAbsentCount++
    if (notAbsent.length < NOTED) notAbsent.push({ atMs: Math.round(at - began), result })
  }
  const loop = (async () => {
    while (true) {
      await observe()
      if (stopping) return
      await Bun.sleep(intervalMs)
    }
  })()
  return {
    async stop(): Promise<PresenceWatch> {
      stopping = true
      await loop
      await observe()
      return { observations, spanMs: Math.round(performance.now() - began), maxGapMs: Math.ceil(maxGap), notAbsentCount, notAbsent }
    },
  }
}
