import path from "path"
import net from "net"
import { readFileSync } from "fs"
import { copyFile, mkdir, readFile, rename, rm } from "fs/promises"
import { createComputed, createEffect, createSignal, on, onCleanup } from "solid-js"
import { useRenderer } from "@opentui/solid"
import type { LocationRef } from "@opencode/client"
import { Flock } from "@opencode/util/flock"
import {
  attachDraftDisk,
  requestMounted,
  windowDrafts,
  type DraftEntry,
  type DraftTransfer,
} from "../component/prompt/draft-stash"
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
// text. Each window also holds a presence endpoint, a named pipe (a socket in `<state>/<channel>/presence` outside
// Windows), which disappears or refuses once the process ends, however it ends. When a tab's composer shows with nothing
// typed, the drafts that ended windows left for that tab move to it: under the file lock, only into a composer still
// empty, and in the same write that records them as this window's, so a draft is never shown twice or held nowhere.
// An open window's drafts are never taken. Around a send this is best effort: a kill while a prompt is being admitted
// can lose its text or bring it back.

/** One window's unsent text for one tab: a session ID, or `home:<folder>` for the new-session tab. */
export type DraftSlot = {
  window: string
  key: string
  time: number
  rev: string
  cursor?: number
  /** A window that is showing this slot's text: no other window takes it while that window is open. */
  reserved?: string
  prompt: PromptInfo
}

function same(a: DraftSlot, b: DraftSlot) {
  return a.window === b.window && a.key === b.key && a.rev === b.rev
}

/** A slot no window has rewritten for this long is pruned at the next write. */
export const DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// Typing writes at most this often; the last moment of typing before a kill can be this old.
const WRITE_DELAY_MS = 500
// A transfer that waited longer than this for the lock is dropped: the composer may be in use by then.
const TRANSFER_WINDOW_MS = 2_000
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
    presence: path.join(paths.state, app.channel, "presence"),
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
  // The new-session tab moved to another folder: that folder's drafts, if its composer is empty.
  createEffect(on(home, () => requestMounted(undefined, renderer.widthMethod), { defer: true }))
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

type Transfer = DraftTransfer & { sessionID: string | undefined; key: string; asked: number }

export function createDraftFile(input: {
  file: string
  locks: string
  /** Directory for the presence socket outside Windows. */
  presence: string
  home: () => string
  drafts: () => { sessionID: string | undefined; entry: DraftEntry }[]
  restored?: (count: number) => void
  window?: string
  now?: () => number
  delay?: number
  /** How long after a request its answer may still fill a composer. */
  answerWithin?: number
}) {
  const window = input.window ?? crypto.randomUUID()
  const now = input.now ?? Date.now
  const key = (sessionID: string | undefined) => sessionID ?? input.home()
  const where = (owner: string) => presencePath(input.presence, owner)
  const transfers: Transfer[] = []
  // Slots this window reserved and showed; the next write removes them, with the composer's text in the same file.
  const delivered: DraftSlot[] = []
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
  // Nothing is written before this window's presence exists, so no window can take its drafts as an ended one's.
  const presence = listen(where(window), input.presence)

  const file = {
    window,
    /**
     * Asks for the drafts ended windows left for this tab. Under the file lock, if the tab's key is unchanged and the
     * transfer is still eligible, one write records them as this window's and removes the originals; only then are
     * they shown.
     */
    request(sessionID: string | undefined, transfer: DraftTransfer) {
      const target = key(sessionID)
      if (state.closing || forgotten.has(target)) return
      const text = readNow(input.file)
      // Unreadable now: a later mount asks again.
      if (text instanceof Error) return
      if (!decode(text).drafts.some((slot) => slot.key === target && slot.window !== window)) return
      transfers.push({ ...transfer, sessionID, key: target, asked: performance.now() })
      void file.flush()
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
    if (!(await presence)) throw new Error("Prompt drafts are not saved: this window's presence did not open")
    const asked = transfers.splice(0)
    const deleted = [...deleting]
    const shown = [...delivered]
    // A failed write showed nothing: its requests wait for the retry, and any reservation it made is this window's.
    const offers = await locked(asked, deleted, shown).catch((error: unknown) => {
      transfers.unshift(...asked)
      throw error
    })
    deleted.forEach((sessionID) => deleting.delete(sessionID))
    delivered.splice(0, shown.length)
    // Shown only to a composer still empty, untouched and in the same folder; otherwise the reservation lapses at the
    // next write and the drafts stay where they were.
    offers
      .filter((offer) => key(offer.transfer.sessionID) === offer.transfer.key && offer.transfer.eligible())
      .forEach((offer) => {
        offer.transfer.show(offer.prompt)
        delivered.push(...offer.slots)
        input.restored?.(offer.slots.length)
        file.changed(true)
      })
  }

  function locked(asked: Transfer[], deleted: string[], shown: DraftSlot[]) {
    return Flock.withLock(
      input.file,
      async () => {
        const current = decode(await readText(input.file))
        if (current.status === "unsupported")
          throw new Error(`Leaving ${input.file} unchanged: it is not a version ${VERSION} prompt draft file`)
        // Bytes this window cannot read are kept beside the file rather than overwritten.
        if (current.status === "corrupt") await rename(input.file, `${input.file}.corrupt-${now()}`)
        // Still wanted: answered in time, for the same tab key (a new-session tab may have changed folder), by a
        // composer still empty and untouched since it asked; one request per key.
        const wanted = asked.filter(
          (transfer) =>
            performance.now() - transfer.asked <= (input.answerWithin ?? TRANSFER_WINDOW_MS) &&
            key(transfer.sessionID) === transfer.key &&
            transfer.eligible(),
        )
        const live = wanted.filter(
          (transfer, index) => wanted.findIndex((other) => other.key === transfer.key) === index,
        )
        // Slots this window showed: their text is in its composers now, so this write removes them.
        const gone = (slot: DraftSlot) => shown.some((taken) => same(taken, slot))
        const candidates = current.drafts.filter(
          (slot) =>
            slot.window !== window &&
            live.some((transfer) => transfer.key === slot.key) &&
            !forgotten.has(slot.key) &&
            !gone(slot),
        )
        const owners = new Set(
          candidates.flatMap((slot) => [
            slot.window,
            ...(slot.reserved && slot.reserved !== window ? [slot.reserved] : []),
          ]),
        )
        const ended = new Set(
          (await Promise.all([...owners].map(async (owner) => ((await isOpen(where(owner))) ? [] : [owner])))).flat(),
        )
        // Free: its window has ended and no open window other than this one holds it reserved.
        const free = (slot: DraftSlot) =>
          ended.has(slot.window) && (!slot.reserved || slot.reserved === window || ended.has(slot.reserved))
        // Under the lock, so no other window can reserve the same slots.
        const offers = live.flatMap((transfer) => {
          const slots = candidates
            .filter((slot) => slot.key === transfer.key && free(slot))
            .toSorted((a, b) => a.time - b.time)
          if (slots.length === 0) return []
          const prompt = transfer.merge(slots.map((slot) => ({ prompt: slot.prompt, cursor: slot.cursor ?? Infinity })))
          return [{ transfer, slots, prompt }]
        })
        const offered = (slot: DraftSlot) => offers.some((offer) => offer.slots.includes(slot))
        // One immutable copy: the composers keep changing while the file is written.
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
        // Compare with the file, not a remembered write.
        const own = current.drafts
          .filter((slot) => slot.window === window)
          .map((slot) => ({ key: slot.key, cursor: slot.cursor, prompt: slot.prompt }))
        if (
          offers.length === 0 &&
          deleted.length === 0 &&
          !current.drafts.some((slot) => gone(slot) || slot.reserved === window) &&
          JSON.stringify(own) === JSON.stringify(mine)
        )
          return []
        if (current.invalid) await copyFile(input.file, `${input.file}.invalid-${now()}`)
        const cutoff = now() - DRAFT_RETENTION_MS
        // Reservations this window made and did not use lapse here; new offers are reserved.
        // A reserved slot starts a new retention period: an offer declined later must not leave it already expired.
        const others = current.drafts
          .filter(
            (slot) =>
              slot.window !== window &&
              (slot.time >= cutoff || offered(slot)) &&
              !forgotten.has(slot.key) &&
              !gone(slot),
          )
          .map((slot) => {
            if (offered(slot)) return { ...slot, reserved: window, time: now() }
            if (slot.reserved === window) return { ...slot, reserved: undefined }
            return slot
          })
        const stamp = { window, time: now(), rev: crypto.randomUUID() }
        const drafts = [...others, ...mine.map((slot) => ({ ...stamp, ...slot }))]
        await (drafts.length === 0
          ? rm(input.file, { force: true })
          : writeJsonAtomic(input.file, { version: VERSION, drafts }))
        return offers
      },
      { dir: input.locks },
    )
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
      ...(typeof slot.reserved === "string" ? { reserved: slot.reserved } : {}),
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

// A composer mounts synchronously, so its request checks the file synchronously; a file held open by a scanner gets
// two short retries.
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

// Under this home's state folder rather than the temp folder, so every window of the home finds the same endpoint.
function presencePath(directory: string, window: string) {
  if (process.platform === "win32") return `\\\\.\\pipe\\opencode-drafts-${window}`
  return path.join(directory, `${window.slice(0, 12)}.sock`)
}

// Resolves to a stop function, or undefined when the presence could not open (then this window writes nothing).
async function listen(endpoint: string, directory: string) {
  if (process.platform !== "win32") await mkdir(directory, { recursive: true }).catch(() => undefined)
  return new Promise<(() => Promise<void>) | undefined>((resolve) => {
    const server = net.createServer((socket) => socket.end())
    server.once("error", (error) => {
      console.error("Could not open the prompt-draft presence endpoint", error)
      resolve(undefined)
    })
    server.listen(endpoint, () =>
      resolve(async () => {
        await new Promise<void>((done) => server.close(() => done()))
        if (process.platform !== "win32") await rm(endpoint, { force: true }).catch(() => undefined)
      }),
    )
  })
}

// An owner has ended when its endpoint is missing or refuses. Anything else, a timeout included, counts as open: its
// drafts stay for later.
function isOpen(endpoint: string) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect(endpoint)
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
      const ended = error.code === "ENOENT" || error.code === "ECONNREFUSED"
      // A socket file left by an abrupt exit.
      if (ended && process.platform !== "win32") void rm(endpoint, { force: true }).catch(() => undefined)
      resolve(!ended)
    })
  })
}
