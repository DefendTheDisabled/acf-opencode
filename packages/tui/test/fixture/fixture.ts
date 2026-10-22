import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import type { ThemeSource } from "../../src/context/theme"

export const emptyThemeSource: ThemeSource = { discover: () => Promise.resolve({}) }

export async function tmpdir() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode-tui-test-")))
  return {
    path: directory,
    async [Symbol.asyncDispose]() {
      await remove(directory)
    },
  }
}

// The TUI saves state without awaiting the write (writeJsonAtomic), so on Windows a save still in
// flight when a test ends can hold a handle and fail removal with EBUSY. Bun ignores rm's
// maxRetries, so retry briefly here; a handle still held after about two seconds is a real leak
// and still fails the test.
const RETRY = new Set(["EBUSY", "EPERM", "ENOTEMPTY"])

async function remove(directory: string, attempt = 1): Promise<void> {
  const error = await rm(directory, { recursive: true, force: true }).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => error,
  )
  if (!error) return
  if (attempt >= 10 || !RETRY.has(error.code ?? "")) throw error
  await Bun.sleep(50 * attempt)
  return remove(directory, attempt + 1)
}

// Copies a plugin from fixture/plugin into a temporary directory that resolves this package's dependencies.
export async function copyPlugin(name: string) {
  const root = await tmpdir()
  const directory = path.join(root.path, name)
  const entry = path.join(directory, "tui.tsx")
  await mkdir(directory)
  await symlink(path.join(import.meta.dir, "../../node_modules"), path.join(directory, "node_modules"))
  await Bun.write(entry, Bun.file(path.join(import.meta.dir, "plugin", name, "tui.tsx")))
  return { directory, entry, [Symbol.asyncDispose]: root[Symbol.asyncDispose] }
}
