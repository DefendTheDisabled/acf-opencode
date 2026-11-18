import path from "path"
import { readFileSync } from "fs"
import { rm } from "fs/promises"
import { onCleanup } from "solid-js"
import { Flock } from "@opencode/util/flock"
import { attachDraftDisk, takeDraft, windowDrafts, type DraftEntry } from "../component/prompt/draft-stash"
import { useEvent } from "../context/event"
import { useTuiApp, useTuiLifecycle, useTuiPaths } from "../context/runtime"
import { readText, writeJsonAtomic } from "../util/persistence"
import { parsePromptInfo, type PromptInfo } from "./history"

// ACF: unsent composer text survives a restart that kills the window. Each window keeps its tabs' drafts in one shared
// file, `<state>/<channel>/prompt-drafts.json`, as slots it alone rewrites, so two windows never overwrite each
// other's text. When a tab's composer first mounts, it takes the drafts other windows left for that tab before this
// window started; its next write removes them from the file.

/** One window's unsent text for one tab: a session ID, or `home:<cwd>` for a window's new-session tab. */
export type DraftSlot = {
  window: string
  key: string
  time: number
  cursor?: number
  prompt: PromptInfo
}

/** A slot no window has rewritten for this long is pruned at the next write. */
export const DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// Typing writes at most this often; the text of the last moment before a kill can be this old.
const WRITE_DELAY_MS = 500

export function PromptDrafts() {
  const paths = useTuiPaths()
  const app = useTuiApp()
  const event = useEvent()
  const file = createDraftFile({
    file: path.join(paths.state, app.channel, "prompt-drafts.json"),
    locks: path.join(paths.state, app.channel, "locks"),
    cwd: paths.cwd,
    drafts: windowDrafts,
  })
  const detach = attachDraftDisk(file)
  // A graceful exit writes once more; whichever of the finalizer and the cleanup comes first does it.
  const close = () => file.close().finally(detach)
  useTuiLifecycle().add(close)
  onCleanup(
    event.on("session.deleted", (evt) => {
      takeDraft(evt.data.sessionID)
      file.forget(evt.data.sessionID)
    }),
  )
  onCleanup(() => void close())
  return null
}

export function createDraftFile(input: {
  file: string
  locks: string
  cwd: string
  drafts: () => { sessionID: string | undefined; entry: DraftEntry }[]
  window?: string
  now?: () => number
  delay?: number
}) {
  const window = input.window ?? crypto.randomUUID()
  const now = input.now ?? Date.now
  const key = (sessionID: string | undefined) => sessionID ?? `home:${input.cwd}`
  const claimed: DraftSlot[] = []
  // Deleted sessions: never written again by this window. `deleting` holds those whose slots the file may still hold.
  const forgotten = new Set<string>()
  const deleting = new Set<string>()
  const state = {
    // Read once, before any composer mounts. Slots written later belong to windows that were running after this one
    // started, so they are left to their own window.
    left: parseDraftFile(readSync(input.file)).filter((slot) => slot.window !== window),
    // This window's slots as last written, without their times. "[]" before the first write, so a window that never
    // holds a draft never writes.
    written: "[]",
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    failures: 0,
    queue: Promise.resolve(),
    closing: undefined as Promise<void> | undefined,
  }

  const file = {
    window,
    /** Takes the drafts other windows left for this tab, oldest first. A later call for the tab returns none. */
    restore(sessionID: string | undefined): DraftEntry[] {
      const target = key(sessionID)
      const taken = state.left.filter((slot) => slot.key === target).toSorted((a, b) => a.time - b.time)
      if (taken.length === 0) return []
      state.left = state.left.filter((slot) => slot.key !== target)
      claimed.push(...taken)
      file.changed(true)
      return taken.map((slot) => ({ prompt: slot.prompt, cursor: slot.cursor ?? Infinity }))
    },
    /** Schedules a write; `cleared` (a submit or a cleared composer) writes at once, so a sent draft cannot return. */
    changed(cleared: boolean) {
      if (state.closing) return
      if (cleared) {
        void file.flush()
        return
      }
      if (state.timer) return
      state.timer = setTimeout(() => {
        state.timer = undefined
        void file.flush()
      }, input.delay ?? WRITE_DELAY_MS)
    },
    /** Drops every window's draft for a deleted session at the next write. */
    forget(sessionID: string) {
      forgotten.add(sessionID)
      deleting.add(sessionID)
      state.left = state.left.filter((slot) => slot.key !== sessionID)
      file.changed(true)
    },
    flush() {
      clearTimeout(state.timer)
      state.timer = undefined
      state.queue = state.queue.then(write).then(
        () => {
          state.failures = 0
        },
        (error: unknown) => {
          // A lock contended by another window can fail a write; nothing else may change to cause another, so retry.
          state.failures++
          if (state.failures === 1) console.error("Failed to persist prompt drafts", error)
          if (state.closing || state.timer) return
          state.timer = setTimeout(
            () => {
              state.timer = undefined
              void file.flush()
            },
            Math.min((input.delay ?? WRITE_DELAY_MS) * 2 ** state.failures, 30_000),
          )
        },
      )
      return state.queue
    },
    close() {
      state.closing ??= file.flush()
      return state.closing
    },
  }
  return file

  async function write() {
    const released = [...claimed]
    const deleted = [...deleting]
    await Flock.withLock(
      input.file,
      async () => {
        const mine = input
          .drafts()
          .map((item) => ({
            key: key(item.sessionID),
            cursor: Number.isFinite(item.entry.cursor) ? item.entry.cursor : undefined,
            prompt: item.entry.prompt,
          }))
          .filter((slot) => !forgotten.has(slot.key))
        const content = JSON.stringify(mine)
        if (released.length === 0 && deleted.length === 0 && content === state.written) return
        const cutoff = now() - DRAFT_RETENTION_MS
        const others = parseDraftFile(await readText(input.file).catch(() => "")).filter(
          (slot) =>
            slot.window !== window &&
            slot.time >= cutoff &&
            !forgotten.has(slot.key) &&
            // Only the exact slot taken: a window still running may have rewritten its slot since.
            !released.some(
              (taken) => taken.window === slot.window && taken.key === slot.key && taken.time === slot.time,
            ),
        )
        const time = now()
        const drafts = [...others, ...mine.map((slot) => ({ window, time, ...slot }))]
        await (drafts.length === 0
          ? rm(input.file, { force: true })
          : writeJsonAtomic(input.file, { version: 1, drafts }))
        state.written = content
      },
      { dir: input.locks },
    )
    claimed.splice(0, released.length)
    deleted.forEach((sessionID) => deleting.delete(sessionID))
  }
}

export function parseDraftFile(text: string): DraftSlot[] {
  const value = parseJson(text)
  if (!value || typeof value !== "object") return []
  const drafts = (value as Record<string, unknown>).drafts
  if (!Array.isArray(drafts)) return []
  return drafts.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return []
    const slot = item as Record<string, unknown>
    const prompt = parsePromptInfo(slot.prompt)
    if (!prompt || typeof slot.window !== "string" || typeof slot.key !== "string" || typeof slot.time !== "number")
      return []
    return [
      {
        window: slot.window,
        key: slot.key,
        time: slot.time,
        ...(typeof slot.cursor === "number" ? { cursor: slot.cursor } : {}),
        prompt,
      },
    ]
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function readSync(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}
