import { batch, createContext, onCleanup, useContext, type ParentProps } from "solid-js"
import { createStore, produce, reconcile, type Store } from "solid-js/store"
import path from "path"
import { mkdirSync, readFileSync, statSync } from "fs"
import { Flock } from "@opencode/util/flock"
import { writeJsonAtomic } from "../util/persistence"
import { safeWatch } from "../util/watch"
import { useTuiApp, useTuiPaths } from "./runtime"

type Options<Value extends object> = {
  readonly initial: Value
  /** Reconcile key for arrays inside the stored value, preserving item identity across updates. Defaults to "id". */
  readonly key?: string
  /**
   * ACF: for a layout worth protecting. The store never writes over an existing file it cannot read or that fails
   * `valid`, and keeps `<key>.last-good.json` for its owner to restore. A version replaces that copy at once when it
   * `covers` it; one that keeps less replaces it only after standing a day as the saved file.
   */
  readonly guard?: {
    readonly valid: (value: object) => boolean
    readonly covers: (next: Value, saved: Value) => boolean
  }
}

type Entry<Value extends object> = readonly [Store<Value>, (mutation: (draft: Value) => void) => Promise<void>]
type MemoryEntry<Value extends object> = readonly [Store<Value>, (mutation: (draft: Value) => void) => void]

export interface Storage {
  store<Value extends object>(
    key: string,
    options: Options<Value>,
  ): readonly [Store<Value>, (mutation: (draft: Value) => void) => Promise<void>]
  /**
   * Ephemeral in-process state. Entries are memoized here, above consumer
   * lifecycles, so the same live store survives plugin hot reloads; it is
   * gone when the TUI exits. Updates are synchronous and values need not be
   * JSON-serializable.
   */
  memory<Value extends object>(key: string, options: { readonly initial: Value }): MemoryEntry<Value>
  flush(): Promise<void>
}

function clone<Value extends object>(value: Value) {
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError("Storage values must be JSON-compatible objects")
  const result = JSON.parse(json) as Value
  if (typeof result !== "object" || result === null) throw new TypeError("Storage values must be objects")
  return result as Value
}

// A smaller layout replaces the last-good copy only after it has stood this long as the saved file, so a burst of bad
// writes (each tab closing in turn) cannot reach the copy, while a deliberate cleanup becomes the new copy the next day.
const LAST_GOOD_HOLD_MS = 24 * 60 * 60_000
const utf8 = new TextDecoder("utf-8", { fatal: true })

function aged(file: string) {
  const stats = statSync(file, { throwIfNoEntry: false })
  return stats === undefined || Date.now() - stats.mtimeMs >= LAST_GOOD_HOLD_MS
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function segment(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) || value === "." || value === "..")
    throw new TypeError(`Invalid storage segment: ${value}`)
  return value
}

export function createStorage(root: string, channel: string) {
  const entries = new Map<string, { readonly value: Entry<object>; readonly reload: () => void }>()
  const memories = new Map<string, MemoryEntry<object>>()
  const pending = new Set<Promise<void>>()
  const directory = path.join(root, segment(channel), "tui")
  const locks = path.join(root, segment(channel), "locks")
  mkdirSync(directory, { recursive: true })

  const storage: Storage = {
    store<Value extends object>(key: string, options: Options<Value>) {
      const file = path.join(directory, segment(key) + ".json")
      const existing = entries.get(file)
      if (existing) return existing.value as Entry<Value>

      // ACF: for a guarded store, a file that exists but cannot be read or validated now is not an empty one. Loading
      // the initial value and writing it back is how one failed read could replace every folder's tabs, so that file is
      // never written over and the last-good copy stands in on screen until it reads again. `read` gives null for a
      // missing file and undefined for an unreadable one.
      const guard = options.guard
      const lastGood = path.join(directory, segment(key) + ".last-good.json")
      const read = (target: string) => {
        try {
          // Invalid UTF-8 would otherwise decode to replacement characters and be written back changed.
          const text = guard === undefined ? readFileSync(target, "utf8") : utf8.decode(readFileSync(target))
          const value = clone(JSON.parse(text) as Value)
          return guard === undefined || guard.valid(value) ? value : undefined
        } catch (error) {
          return missing(error) ? null : undefined
        }
      }
      const load = () => {
        const value = read(file)
        if (value) return value
        if (value === undefined && guard !== undefined) return read(lastGood) || clone(options.initial)
        return clone(options.initial)
      }
      // `current` is the saved file's content just before a write replaces it, so the file's age is how long it stood.
      const keep = async (current: Value) => {
        if (guard === undefined) return
        const saved = read(lastGood)
        if (saved && JSON.stringify(saved) === JSON.stringify(current)) return
        if (saved && !guard.covers(current, saved) && !aged(file)) return
        await writeJsonAtomic(lastGood, current)
      }
      const [store, setStore] = createStore(load())
      const merge = (next: Value) => reconcile(next, { key: options.key })
      const reload = () => {
        const next = read(file)
        if (next === undefined && guard !== undefined) return
        batch(() => setStore(merge(next || clone(options.initial))))
      }
      const update = (mutation: (draft: Value) => void) => {
        const operation = Flock.withLock(
          file,
          async () => {
            const current = read(file)
            if (current === undefined && guard !== undefined) {
              const draft = clone(store as Value)
              mutation(draft)
              batch(() => setStore(merge(clone(draft))))
              throw new Error(`Not overwriting ${file}: it exists but could not be read; this change is not saved`)
            }
            const draft = clone(current || options.initial)
            mutation(draft)
            const next = clone(draft)
            // The copy is a safeguard; failing to refresh it must not lose the change itself.
            if (current)
              await keep(current).catch((error) => console.error(`Failed to keep a last-good copy of ${file}`, error))
            await writeJsonAtomic(file, next)
            batch(() => setStore(merge(next)))
          },
          { dir: locks },
        )
        pending.add(operation)
        operation.then(
          () => pending.delete(operation),
          () => pending.delete(operation),
        )
        return operation
      }
      const entry = [store, update] as const
      entries.set(file, { value: entry as Entry<object>, reload })
      return entry
    },
    memory<Value extends object>(key: string, options: { readonly initial: Value }) {
      const existing = memories.get(key)
      if (existing) return existing as MemoryEntry<Value>
      const [store, setStore] = createStore(options.initial)
      const entry = [store, (mutation: (draft: Value) => void) => setStore(produce(mutation))] as const
      memories.set(key, entry as MemoryEntry<object>)
      return entry
    },
    async flush() {
      const failures: unknown[] = []
      while (pending.size > 0) {
        const results = await Promise.allSettled(pending)
        failures.push(...results.filter((result) => result.status === "rejected").map((result) => result.reason))
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, "Storage writes failed")
    },
  }

  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  let watcher = safeWatch(directory, () => {
    clearTimeout(reloadTimer)
    // Atomic writes notify for the temporary file before its final rename, and some
    // platforms coalesce the rename event. Reload after the event burst has settled.
    reloadTimer = setTimeout(() => entries.forEach((entry) => entry.reload()), 50)
  })
  watcher?.on("error", () => {
    clearTimeout(reloadTimer)
    watcher = undefined
  })
  return {
    storage,
    close: () => {
      clearTimeout(reloadTimer)
      watcher?.close()
    },
  }
}

const Context = createContext<Storage>()

export function StorageProvider(props: ParentProps) {
  const result = createStorage(useTuiPaths().state, useTuiApp().channel)
  onCleanup(result.close)
  return <Context.Provider value={result.storage}>{props.children}</Context.Provider>
}

export function useStorage() {
  const storage = useContext(Context)
  if (!storage) throw new Error("StorageProvider is missing")
  return storage
}

export function useStorageOptional() {
  return useContext(Context)
}
