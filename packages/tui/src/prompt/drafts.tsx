import path from "path"
import { readFileSync } from "fs"
import { readFile, rename, rm } from "fs/promises"
import { createEffect, createSignal, onCleanup } from "solid-js"
import type { LocationRef } from "@opencode/client"
import { Flock } from "@opencode/util/flock"
import { attachDraftDisk, windowDrafts, type DraftEntry } from "../component/prompt/draft-stash"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTuiApp, useTuiLifecycle, useTuiPaths } from "../context/runtime"
import { writeJsonAtomic } from "../util/persistence"
import { parsePromptInfo, type PromptInfo } from "./history"

// ACF: unsent composer text survives a restart that kills the window. Every window keeps its tabs' drafts in one shared
// file, `<state>/<channel>/prompt-drafts.json`, as slots only it rewrites, so two windows never overwrite each other's
// text. When a tab's composer mounts with nothing typed, it takes the drafts other windows wrote for that tab before
// this window started and have not rewritten since: a restart's killed windows, or a window still open that left the
// draft untouched (the open window keeps its text and writes it back at its next write). The next write removes the
// exact slots taken.

/** One window's unsent text for one tab: a session ID, or `home:<folder>` for the new-session tab. */
export type DraftSlot = {
  window: string
  key: string
  time: number
  rev: string
  cursor?: number
  prompt: PromptInfo
}

/** A slot no window has rewritten for this long is pruned at the next write. */
export const DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// Typing writes at most this often; the last moment of typing before a kill can be this old.
const WRITE_DELAY_MS = 500
const VERSION = 1

export function PromptDrafts() {
  const paths = useTuiPaths()
  const app = useTuiApp()
  const event = useEvent()
  const route = useRoute()
  const location = useLocation()
  const data = useData()
  // The new-session tab's folder, followed only while that tab is shown, so a stashed home draft keeps its folder.
  const [home, setHome] = createSignal(homeKey(data.location.default()))
  createEffect(() => {
    if (route.data.type === "home") setHome(homeKey(location.ref ?? data.location.default()))
  })
  const file = createDraftFile({
    file: path.join(paths.state, app.channel, "prompt-drafts.json"),
    locks: path.join(paths.state, app.channel, "locks"),
    home,
    drafts: windowDrafts,
  })
  const detach = attachDraftDisk(file)
  // A graceful exit writes once more; whichever of the lifecycle finalizer and this cleanup comes first does it.
  const close = () => file.close().finally(detach)
  useTuiLifecycle().add(close)
  onCleanup(event.on("session.deleted", (evt) => file.forget(evt.data.sessionID)))
  onCleanup(() => void close())
  return null
}

function homeKey(location: LocationRef) {
  return `home:${location.directory}${location.workspaceID ? `#${location.workspaceID}` : ""}`
}

export function createDraftFile(input: {
  file: string
  locks: string
  home: () => string
  drafts: () => { sessionID: string | undefined; entry: DraftEntry }[]
  window?: string
  now?: () => number
  delay?: number
}) {
  const window = input.window ?? crypto.randomUUID()
  const now = input.now ?? Date.now
  const startedAt = now()
  const key = (sessionID: string | undefined) => sessionID ?? input.home()
  // Taken slots await their removal by the next write; `restored` tabs have already looked at the file.
  const claimed: DraftSlot[] = []
  const restored = new Set<string>()
  // Deleted sessions, never written again; `deleting` holds those whose slots the file may still hold.
  const forgotten = new Set<string>()
  const deleting = new Set<string>()
  const state = {
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    dirty: false,
    running: undefined as Promise<void> | undefined,
    failures: 0,
    closing: undefined as Promise<void> | undefined,
  }

  const file = {
    window,
    /** Takes the drafts other windows left for this tab before this window started, oldest first; once per tab. */
    restore(sessionID: string | undefined): DraftEntry[] {
      const target = key(sessionID)
      if (restored.has(target) || forgotten.has(target)) return []
      const text = readNow(input.file)
      // Unreadable now: leave the drafts for a later mount or window rather than treat the file as empty.
      if (text instanceof Error) return []
      restored.add(target)
      const taken = decode(text)
        .drafts.filter((slot) => slot.window !== window && slot.key === target && slot.time < startedAt)
        .toSorted((a, b) => a.time - b.time)
      if (taken.length === 0) return []
      claimed.push(...taken)
      file.changed(false)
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
      file.changed(true)
    },
    /** Writes now, or once more after the write in progress; resolves when no write is pending. */
    flush() {
      clearTimeout(state.timer)
      state.timer = undefined
      state.dirty = true
      state.running ??= drain()
      return state.running
    },
    /** The exit write, retried briefly: nothing writes after it. */
    close() {
      state.closing ??= [0, 1, 2]
        .reduce(
          (previous, attempt) =>
            previous.then(async () => {
              if (attempt > 0 && state.failures === 0) return
              if (attempt > 0) await Bun.sleep(100)
              await file.flush()
            }),
          Promise.resolve(),
        )
        .then(() => {
          if (state.failures > 0) console.error("Prompt drafts were not saved at exit")
        })
      return state.closing
    },
  }
  return file

  async function drain() {
    while (state.dirty) {
      state.dirty = false
      const error = await write().then(
        () => undefined,
        (cause: unknown) => cause ?? new Error("Prompt draft write failed"),
      )
      if (error) {
        retry(error)
        break
      }
      state.failures = 0
    }
    state.running = undefined
  }

  // A lock contended by another window, or a file held by a scanner, can fail a write; nothing else may change to
  // cause another, so retry with backoff.
  function retry(error: unknown) {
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
  }

  async function write() {
    const released = [...claimed]
    const deleted = [...deleting]
    await Flock.withLock(
      input.file,
      async () => {
        // One immutable copy: the composers keep changing while the file is read and written.
        const mine: { key: string; cursor?: number; prompt: PromptInfo }[] = JSON.parse(
          JSON.stringify(
            input
              .drafts()
              .map((item) => ({
                key: key(item.sessionID),
                cursor: Number.isFinite(item.entry.cursor) ? item.entry.cursor : undefined,
                prompt: item.entry.prompt,
              }))
              .filter((slot) => !forgotten.has(slot.key)),
          ),
        )
        const text = await readFile(input.file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined
          throw error
        })
        const current = decode(text)
        if (current.status === "unsupported")
          throw new Error(`Leaving ${input.file} unchanged: it is not a version ${VERSION} prompt draft file`)
        // A corrupt file is kept beside the new one rather than overwritten.
        if (current.status === "corrupt") await rename(input.file, `${input.file}.corrupt-${now()}`)
        // Compare with the file, not a remembered write: another window may have taken this window's slots.
        const own = current.drafts
          .filter((slot) => slot.window === window)
          .map((slot) => ({ key: slot.key, cursor: slot.cursor, prompt: slot.prompt }))
        if (released.length === 0 && deleted.length === 0 && JSON.stringify(own) === JSON.stringify(mine)) return
        const cutoff = now() - DRAFT_RETENTION_MS
        const others = current.drafts.filter(
          (slot) =>
            slot.window !== window &&
            slot.time >= cutoff &&
            !forgotten.has(slot.key) &&
            // Only the exact slot taken: an open window may have rewritten its slot since.
            !released.some((taken) => taken.window === slot.window && taken.key === slot.key && taken.rev === slot.rev),
        )
        const stamp = { window, time: now(), rev: crypto.randomUUID() }
        const drafts = [...others, ...mine.map((slot) => ({ ...stamp, ...slot }))]
        await (drafts.length === 0
          ? rm(input.file, { force: true })
          : writeJsonAtomic(input.file, { version: VERSION, drafts }))
      },
      { dir: input.locks },
    )
    claimed.splice(0, released.length)
    deleted.forEach((sessionID) => deleting.delete(sessionID))
  }
}

/** The slots of a readable draft file; none for a missing, corrupt or unsupported one. */
export function parseDraftFile(text: string | undefined) {
  return decode(text).drafts
}

function decode(text: string | undefined): {
  status: "ok" | "corrupt" | "unsupported"
  drafts: DraftSlot[]
} {
  if (text === undefined) return { status: "ok", drafts: [] }
  const value = parseJson(text)
  if (!value || typeof value !== "object") return { status: "corrupt", drafts: [] }
  const file = value as Record<string, unknown>
  if (file.version !== VERSION || !Array.isArray(file.drafts)) return { status: "unsupported", drafts: [] }
  return { status: "ok", drafts: file.drafts.flatMap(parseSlot) }
}

function parseSlot(item: unknown): DraftSlot[] {
  if (!item || typeof item !== "object") return []
  const slot = item as Record<string, unknown>
  const prompt = parsePromptInfo(slot.prompt)
  if (
    !prompt ||
    typeof slot.window !== "string" ||
    typeof slot.key !== "string" ||
    typeof slot.time !== "number" ||
    typeof slot.rev !== "string"
  )
    return []
  return [
    {
      window: slot.window,
      key: slot.key,
      time: slot.time,
      rev: slot.rev,
      ...(typeof slot.cursor === "number" ? { cursor: slot.cursor } : {}),
      prompt,
    },
  ]
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// A composer mounts synchronously, so its restore reads synchronously. Only a missing file counts as empty; a file
// held open by a scanner gets two short retries.
function readNow(file: string, attempt = 0): string | undefined | Error {
  try {
    return readFileSync(file, "utf8")
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    if (attempt >= 2) return error
    Bun.sleepSync(20)
    return readNow(file, attempt + 1)
  }
}
