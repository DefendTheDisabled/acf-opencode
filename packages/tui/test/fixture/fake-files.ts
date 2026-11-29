import { spyOn } from "bun:test"
import * as fs from "node:fs/promises"
import path from "node:path"

const root = process.platform === "win32" ? "C:\\fixture" : "/fixture"

/** A path under the fake root, joined with the host's separator. */
export const fixturePath = (...parts: string[]) => path.join(root, ...parts)

interface Layer {
  files: Set<string>
  folders: Set<string>
  /** Every path under the fake root asked about while this set applied. */
  calls: string[]
}

const layers: Layer[] = []
let spy: { mockRestore(): void } | undefined

/**
 * Files and folders that exist only for the test: `fs.promises.stat` answers for them and reports any other path under
 * the fake root missing, without touching the disk. Paths elsewhere reach the real `stat`. Tests that show paths in
 * Markdown use this so the drawn text, and where it wraps, do not depend on the machine's temp folder. Calls nest: the
 * latest set applies until it is disposed.
 */
export function fakeFiles(input: { files?: string[]; folders?: string[] }) {
  const layer: Layer = { files: new Set(input.files ?? []), folders: new Set(input.folders ?? []), calls: [] }
  layers.push(layer)
  if (!spy) {
    const original = fs.stat
    spy = spyOn(fs, "stat").mockImplementation(((file: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
      const name = String(file)
      const top = layers.at(-1)!
      if (name === root || name.startsWith(root + path.sep)) top.calls.push(name)
      if (top.files.has(name) || top.folders.has(name)) return Promise.resolve({ isDirectory: () => top.folders.has(name) })
      if (name === root || name.startsWith(root + path.sep))
        return Promise.reject(Object.assign(new Error(`ENOENT: ${name}`), { code: "ENOENT" }))
      return (original as (...args: unknown[]) => unknown)(file, ...rest)
    }) as never)
  }
  return {
    calls: layer.calls,
    [Symbol.dispose]: () => {
      layers.splice(layers.lastIndexOf(layer), 1)
      if (layers.length > 0) return
      spy?.mockRestore()
      spy = undefined
    },
  }
}
