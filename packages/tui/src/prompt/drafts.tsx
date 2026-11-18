import path from "path"
import os from "os"
import net from "net"
import { readFileSync } from "fs"
import { copyFile, readFile, rename, rm } from "fs/promises"
import { createComputed, createEffect, createSignal, on, onCleanup } from "solid-js"
import { useRenderer } from "@opentui/solid"
import type { LocationRef } from "@opencode/client"
import { Flock } from "@opencode/util/flock"
import { attachDraftDisk, recoverMounted, windowDrafts, type DraftEntry } from "../component/prompt/draft-stash"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTuiApp, useTuiLifecycle, useTuiPaths } from "../context/runtime"
import { useToast } from "../ui/toast"
import { writeJsonAtomic } from "../util/persistence"
import { parsePromptInfo, type PromptInfo } from "./history"

// ACF: unsent composer text survives a restart that kills the window. Every window keeps its tabs' drafts in one shared
// file, `<state>/<channel>/prompt-drafts.json`, as slots only it rewrites, so two windows never overwrite each other's
// text. Each window also holds a presence pipe (a Unix socket outside Windows), which the operating system removes when
// the process ends, however it ends. A starting window checks which windows in the file are gone; a tab's composer,
// when it shows with nothing typed, takes those windows' drafts for that tab, and the next write removes them. A window
// still open keeps its drafts. This is best effort around a send: a kill while a prompt is being admitted can lose its
// text or bring it back.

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
  const toast = useToast()
  const renderer = useRenderer()
  // The new-session tab's folder: the route's when the tab opens (before Home applies it), then any change of folder
  // on the tab, such as /cd. A stashed home draft keeps the folder it was typed for.
  const [home, setHome] = createSignal(homeKey(data.location.default()))
  // The route store is reconciled in place, so read its fields rather than its identity.
  createComputed(() => {
    if (route.data.type === "home") setHome(homeKey(route.data.location ?? data.location.default()))
  })
  createEffect(
    on(
      () => location.ref,
      (ref) => {
        if (ref && route.data.type === "home") setHome(homeKey(ref))
      },
      { defer: true },
    ),
  )
  const file = createDraftFile({
    file: path.join(paths.state, app.channel, "prompt-drafts.json"),
    locks: path.join(paths.state, app.channel, "locks"),
    home,
    drafts: windowDrafts,
    restored: (count) =>
      toast.show({
        message:
          count === 1
            ? "Restored unsent text from a closed window"
            : `Restored ${count} unsent drafts from closed windows, one after another`,
        variant: "info",
      }),
  })
  const detach = attachDraftDisk(file)
  // Composers that showed before the closed windows were known, or a tab that moved to another folder.
  void file.ready().then(() => recoverMounted(renderer.widthMethod))
  createEffect(on(home, () => recoverMounted(renderer.widthMethod), { defer: true }))
  // A graceful exit writes once more; whichever of the lifecycle finalizer and this cleanup comes first does it.
  const close = () => file.close().finally(detach)
  useTuiLifecycle().add(close)
  onCleanup(event.on("session.deleted", (evt) => file.forget(evt.data.sessionID)))
  onCleanup(() => void close().catch(() => undefined))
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
  restored?: (count: number) => void
  window?: string
  now?: () => number
  delay?: number
}) {
  const window = input.window ?? crypto.randomUUID()
  const now = input.now ?? Date.now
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
    // Windows in the file that had ended when this one started; undefined until checked.
    closed: undefined as Set<string> | undefined,
  }
  // Nothing is written before this window's presence exists, so no other window can take its drafts as a closed one's.
  const presence = listen(window)
  const checked = readText(input.file)
    .then((text) => [...new Set(decode(text).drafts.map((slot) => slot.window))].filter((item) => item !== window))
    .then((windows) => Promise.all(windows.map(async (item) => ({ window: item, open: await isOpen(item) }))))
    .then((results) => {
      state.closed = new Set(results.filter((item) => !item.open).map((item) => item.window))
    })
    .catch((error: unknown) => {
      state.closed = new Set()
      console.error("Could not read prompt drafts left by closed windows", error)
    })

  const file = {
    window,
    /** Resolves once the closed windows are known. */
    ready() {
      return checked
    },
    /** Takes the drafts closed windows left for this tab, oldest first; once per tab, and none until `ready`. */
    restore(sessionID: string | undefined): DraftEntry[] {
      const target = key(sessionID)
      const closed = state.closed
      if (!closed || restored.has(target) || forgotten.has(target)) return []
      const text = readNow(input.file)
      // Unreadable now: leave the drafts for a later mount rather than treat the file as empty.
      if (text instanceof Error) return []
      restored.add(target)
      // Read again now: another new window may already have taken some.
      const taken = decode(text)
        .drafts.filter((slot) => slot.key === target && closed.has(slot.window))
        .toSorted((a, b) => a.time - b.time)
      if (taken.length === 0) return []
      claimed.push(...taken)
      file.changed(false)
      input.restored?.(taken.length)
      return taken.map((slot) => ({ prompt: slot.prompt, cursor: slot.cursor ?? Infinity }))
    },
    /** Schedules a write; `cleared` (a submit or a cleared composer) writes at once. */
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
    /** The exit write, retried twice; rejects if it could not be made. Ends this window's presence. */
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
        .finally(() => presence.then((stop) => stop?.()))
        .then(() => {
          if (state.failures > 0) throw new Error("Prompt drafts were not saved at exit")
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
    if (!(await presence)) throw new Error("Prompt drafts are not saved: this window's presence pipe did not open")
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
        const text = await readText(input.file)
        const current = decode(text)
        if (current.status === "unsupported")
          throw new Error(`Leaving ${input.file} unchanged: it is not a version ${VERSION} prompt draft file`)
        // Bytes this window cannot read are kept beside the file rather than overwritten.
        if (current.status === "corrupt") await rename(input.file, `${input.file}.corrupt-${now()}`)
        // Compare with the file, not a remembered write.
        const own = current.drafts
          .filter((slot) => slot.window === window)
          .map((slot) => ({ key: slot.key, cursor: slot.cursor, prompt: slot.prompt }))
        if (released.length === 0 && deleted.length === 0 && JSON.stringify(own) === JSON.stringify(mine)) return
        if (current.invalid) await copyFile(input.file, `${input.file}.invalid-${now()}`)
        const cutoff = now() - DRAFT_RETENTION_MS
        const others = current.drafts.filter(
          (slot) =>
            slot.window !== window &&
            slot.time >= cutoff &&
            !forgotten.has(slot.key) &&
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
  invalid?: boolean
} {
  if (text === undefined) return { status: "ok", drafts: [] }
  const value = parseJson(text)
  if (!value || typeof value !== "object") return { status: "corrupt", drafts: [] }
  const file = value as Record<string, unknown>
  if (file.version !== VERSION || !Array.isArray(file.drafts)) return { status: "unsupported", drafts: [] }
  const drafts = file.drafts.flatMap(parseSlot)
  return { status: "ok", drafts, invalid: drafts.length !== file.drafts.length }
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

// Only a missing file reads as empty.
function readText(file: string) {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

// A composer mounts synchronously, so its restore reads synchronously; a file held open by a scanner gets two short
// retries.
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

function presencePath(window: string) {
  if (process.platform === "win32") return `\\\\.\\pipe\\opencode-drafts-${window}`
  return path.join(os.tmpdir(), `opencode-drafts-${window.slice(0, 16)}.sock`)
}

// Resolves to a stop function, or undefined when the presence could not open.
function listen(window: string) {
  return new Promise<(() => Promise<void>) | undefined>((resolve) => {
    const server = net.createServer((socket) => socket.end())
    server.once("error", (error) => {
      console.error("Could not open the prompt-draft presence pipe", error)
      resolve(undefined)
    })
    server.listen(presencePath(window), () =>
      resolve(async () => {
        await new Promise<void>((done) => server.close(() => done()))
        if (process.platform !== "win32") await rm(presencePath(window), { force: true }).catch(() => undefined)
      }),
    )
  })
}

// A window is gone when its presence refuses or is missing. Anything else, a timeout included, counts as open:
// its drafts stay for a later window.
function isOpen(window: string) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect(presencePath(window))
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(true)
    }, 1_000)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      if (error.code === "ECONNREFUSED" && process.platform !== "win32")
        void rm(presencePath(window), { force: true }).catch(() => undefined)
      resolve(!(error.code === "ENOENT" || error.code === "ECONNREFUSED"))
    })
  })
}
