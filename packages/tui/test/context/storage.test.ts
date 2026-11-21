import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "fs"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { createStorage } from "../../src/context/storage"

afterEach(() => {
  spyOn(fs, "watch").mockRestore()
})

test("createStorage degrades gracefully when fs.watch throws (e.g. ENOSPC)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  // fs.watch throws synchronously when inotify_add_watch fails (e.g. the watch
  // limit is exhausted). Simulate that scoped to this test only.
  spyOn(fs, "watch").mockImplementation(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device, watch '/some/dir'"), { code: "ENOSPC" })
  })

  try {
    let result: ReturnType<typeof createStorage> | undefined
    expect(() => {
      result = createStorage(dir, "next")
    }).not.toThrow()

    // storage should still be usable even though the live-reload watcher failed to attach
    const [store, update] = result!.storage.store("kv", { initial: { count: 0 } })
    expect(store.count).toBe(0)
    await update((draft) => {
      draft.count = 1
    })
    expect(store.count).toBe(1)
    expect(() => result!.close()).not.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ACF: guarded stores, the protection session tabs use. Each case writes through `update` and then reads the file
// itself, so what is asserted is what the next window would load.
type Layout = { global: { tabs: string[] }; cwd: Record<string, { tabs: string[] }> }

const guard = {
  valid: (value: object) => "global" in value && "cwd" in value,
  covers: (next: Layout, saved: Layout) =>
    next.global.tabs.length >= saved.global.tabs.length &&
    Object.entries(saved.cwd).every(([key, scope]) => (next.cwd[key]?.tabs.length ?? 0) >= scope.tabs.length),
}
const initial: Layout = { global: { tabs: [] }, cwd: {} }

function guarded(options: { file?: string; lastGood?: string; guard?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "storage-guard-"))
  const directory = path.join(root, "next", "tui")
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, "tabs.json")
  const lastGood = path.join(directory, "tabs.last-good.json")
  if (options.file !== undefined) fs.writeFileSync(file, options.file)
  if (options.lastGood !== undefined) fs.writeFileSync(lastGood, options.lastGood)
  const storage = createStorage(root, "next")
  const [store, update] = storage.storage.store<Layout>("tabs", {
    initial,
    ...(options.guard === false ? {} : { guard }),
  })
  return {
    store,
    update,
    file,
    lastGood,
    read: (target: string) => fs.readFileSync(target, "utf8"),
    [Symbol.dispose]() {
      storage.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const layout = (cwd: Record<string, string[]>): Layout => ({
  global: { tabs: [] },
  cwd: Object.fromEntries(Object.entries(cwd).map(([key, tabs]) => [key, { tabs }])),
})

test("a guarded store creates its file when none exists", async () => {
  using store = guarded()
  await store.update((draft) => {
    draft.cwd.a = { tabs: ["one"] }
  })
  expect(JSON.parse(store.read(store.file))).toEqual(layout({ a: ["one"] }))
  // Nothing was replaced, so there is nothing to keep aside.
  expect(fs.existsSync(store.lastGood)).toBe(false)
})

test.each([
  ["unparseable", '{"cwd": {"a": {"tabs": ["one"'],
  ["the wrong shape", '{"tabs": ["one"]}'],
])("a guarded store leaves an %s file byte for byte and keeps the change in memory", async (_, bytes) => {
  using store = guarded({ file: bytes })
  expect(store.store).toEqual(initial)

  const error = await store
    .update((draft) => {
      draft.cwd.b = { tabs: ["two"] }
    })
    .catch((error: unknown) => error)

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("Not overwriting")
  expect(store.read(store.file)).toBe(bytes)
  expect(store.store.cwd.b?.tabs).toEqual(["two"])
})

test("an unguarded store still replaces an unparseable file, as upstream does", async () => {
  // The control for the case above: the same file and update without the guard is written over.
  using store = guarded({ file: '{"cwd": {"a": {"tabs": ["one"', guard: false })
  await store.update((draft) => {
    draft.cwd.b = { tabs: ["two"] }
  })
  expect(JSON.parse(store.read(store.file))).toEqual(layout({ b: ["two"] }))
})

test("a guarded store shows the last-good copy while its file cannot be read", () => {
  const saved = layout({ a: ["one", "two"] })
  using store = guarded({ file: "{", lastGood: JSON.stringify(saved) })
  expect(store.store).toEqual(saved)
})

test("an update can empty one folder and leaves every other folder's tabs", async () => {
  using store = guarded({ file: JSON.stringify(layout({ a: ["one", "two"], b: ["three"] })) })
  await store.update((draft) => {
    draft.cwd.a = { tabs: [] }
  })
  expect(JSON.parse(store.read(store.file))).toEqual(layout({ a: [], b: ["three"] }))
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: ["one", "two"], b: ["three"] }))
})

test("closing tabs one by one cannot shrink the last-good copy until it has stood a day", async () => {
  using store = guarded({ file: JSON.stringify(layout({ a: ["one", "two", "three"] })) })
  for (const remaining of [["two", "three"], ["three"], []]) {
    await store.update((draft) => {
      draft.cwd.a = { tabs: remaining }
    })
  }
  expect(JSON.parse(store.read(store.file))).toEqual(layout({ a: [] }))
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: ["one", "two", "three"] }))

  // Once the smaller layout has stood a day as the saved file it is the deliberate one, and replaces the copy at the
  // next write.
  const old = new Date(Date.now() - 25 * 60 * 60_000)
  fs.utimesSync(store.file, old, old)
  await store.update((draft) => {
    draft.cwd.b = { tabs: ["four"] }
  })
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: [] }))
})

test("an old last-good copy is not replaced by a layout that has only just shrunk", async () => {
  // The copy's own age says nothing about how long the smaller layout stood.
  const full = JSON.stringify(layout({ a: ["one", "two", "three"] }))
  using store = guarded({ file: full, lastGood: full })
  const old = new Date(Date.now() - 25 * 60 * 60_000)
  fs.utimesSync(store.lastGood, old, old)
  fs.utimesSync(store.file, old, old)
  await store.update((draft) => {
    draft.cwd.a = { tabs: [] }
  })
  await store.update((draft) => {
    draft.cwd.b = { tabs: ["four"] }
  })
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: ["one", "two", "three"] }))
})

test("a folder's loss does not hide behind tabs opened in another folder", async () => {
  using store = guarded({
    file: JSON.stringify(layout({ a: ["one", "two"], b: [] })),
    lastGood: JSON.stringify(layout({ a: ["one", "two"], b: [] })),
  })
  await store.update((draft) => {
    draft.cwd.a = { tabs: [] }
    draft.cwd.b = { tabs: ["three", "four"] }
  })
  await store.update((draft) => {
    draft.cwd.c = { tabs: ["five"] }
  })
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: ["one", "two"], b: [] }))
})

test("a guarded store leaves a file that is not valid UTF-8 byte for byte", async () => {
  const bytes = Buffer.concat([
    Buffer.from('{"global": {"tabs": []}, "cwd": {"a": {"tabs": ["'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"]}}}'),
  ])
  using store = guarded()
  fs.writeFileSync(store.file, bytes)
  const error = await store
    .update((draft) => {
      draft.cwd.b = { tabs: ["two"] }
    })
    .catch((error: unknown) => error)
  expect(String(error)).toContain("Not overwriting")
  expect(Buffer.compare(fs.readFileSync(store.file), bytes)).toBe(0)
})

test("a failure to refresh the last-good copy does not lose the change", async () => {
  using store = guarded({ file: JSON.stringify(layout({ a: ["one"] })) })
  // A directory where the copy belongs makes its write fail.
  fs.mkdirSync(store.lastGood)
  const errors = spyOn(console, "error").mockImplementation(() => {})
  try {
    await store.update((draft) => {
      draft.cwd.a = { tabs: ["one", "two"] }
    })
  } finally {
    errors.mockRestore()
  }
  expect(JSON.parse(store.read(store.file))).toEqual(layout({ a: ["one", "two"] }))
})

test("a larger layout replaces the last-good copy at once", async () => {
  using store = guarded({
    file: JSON.stringify(layout({ a: ["one", "two"] })),
    lastGood: JSON.stringify(layout({ a: ["one"] })),
  })
  await store.update((draft) => {
    draft.cwd.a = { tabs: ["one", "two", "three"] }
  })
  expect(JSON.parse(store.read(store.lastGood))).toEqual(layout({ a: ["one", "two"] }))
})
